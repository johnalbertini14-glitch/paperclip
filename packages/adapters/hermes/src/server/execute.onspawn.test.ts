/**
 * Regression test for onSpawn forwarding in the hermes-local adapter.
 *
 * Ensures ctx.onSpawn is forwarded to runChildProcess() so the orphan
 * reaper can track live child processes by PID, preventing false-positive
 * reaps on runs whose updatedAt becomes stale.
 *
 * @see https://github.com/paperclipai/paperclip/issues/8723
 */

import { describe, expect, it, vi, beforeEach } from "vitest";

// Mock the adapter-utils server-utils module that execute.ts imports from.
// We intercept runChildProcess so we can inspect its opts without spawning
// a real child process.
vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return {
    ...actual,
    runChildProcess: vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
    })),
  };
});

// Mock fs and path resolution to avoid real file reads in execute()
vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(async () => ""),
  writeFile: vi.fn(async () => undefined),
  mkdtemp: vi.fn(async (prefix: string) => `${prefix}test`),
  mkdir: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
  access: vi.fn(async () => undefined),
  readdir: vi.fn(async () => []),
  stat: vi.fn(async () => ({ isFile: () => true, isDirectory: () => false })),
}));

import { execute } from "./execute.js";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";
import * as fs from "node:fs/promises";

function makeCtx(overrides: Record<string, unknown> = {}) {
  const onSpawn = vi.fn(async () => undefined);
  return {
    ctx: {
      runId: "test-run-1",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Hermes",
        adapterType: "hermes_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command: "/usr/bin/hermes",
        timeoutSec: 60,
        graceSec: 5,
        ...overrides,
      },
      context: {
        issueId: "issue-1",
        wakeReason: "manual",
        paperclipWake: null,
      },
      onLog: vi.fn(async () => undefined),
      onMeta: vi.fn(async () => undefined),
      onSpawn,
    } satisfies Record<string, unknown>,
    onSpawn,
  };
}

describe("hermes-local adapter onSpawn forwarding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses the unchanged -q argv shape for a small prompt", async () => {
    const { ctx } = makeCtx({ promptTemplate: "{{taskBody}}" });
    await execute({ ...ctx, context: { ...ctx.context, taskBody: "small prompt" } } as any);
    const args = vi.mocked(serverUtils.runChildProcess).mock.calls.at(-1)![2];
    expect(args[0]).toBe("chat");
    expect(args[1]).toBe("-q");
    expect(args[2]).toContain("small prompt");
    expect(args).not.toContain("--query-file");
  });

  it("passes an oversized prompt through a protected query file and cleans it up", async () => {
    const { ctx } = makeCtx({ promptTemplate: "{{taskBody}}" });
    const prompt = "x".repeat(96 * 1024 + 1);
    await execute({ ...ctx, context: { ...ctx.context, taskBody: prompt } } as any);

    const args = vi.mocked(serverUtils.runChildProcess).mock.calls.at(-1)![2];
    expect(args[0]).toBe("chat");
    expect(args[1]).toBe("--query-file");
    expect(args[2]).toMatch(/paperclip-hermes-prompt-.*\/query\.txt$/);
    expect(args).not.toContain(prompt);
    expect(vi.mocked(fs.writeFile)).toHaveBeenCalledWith(
      args[2],
      expect.stringContaining(prompt),
      { encoding: "utf8", mode: 0o600 },
    );
    expect(vi.mocked(fs.rm)).toHaveBeenCalledWith(
      expect.stringMatching(/paperclip-hermes-prompt-/),
      { recursive: true, force: true },
    );
  });

  it("cleans up the protected query file when child execution rejects", async () => {
    vi.mocked(serverUtils.runChildProcess).mockRejectedValueOnce(new Error("spawn failed"));
    const { ctx } = makeCtx({ promptTemplate: "{{taskBody}}" });
    const prompt = "x".repeat(96 * 1024 + 1);

    await expect(execute({ ...ctx, context: { ...ctx.context, taskBody: prompt } } as any))
      .rejects.toThrow("spawn failed");
    expect(vi.mocked(fs.rm)).toHaveBeenCalledWith(
      expect.stringMatching(/paperclip-hermes-prompt-/),
      { recursive: true, force: true },
    );
  });

  it("forwards ctx.onSpawn to runChildProcess", async () => {
    const { ctx, onSpawn } = makeCtx();

    // execute() will call runChildProcess internally.
    // We expect it to propagate ctx.onSpawn.
    // Because we mocked runChildProcess, the actual child doesn't spawn,
    // but we can verify it was called with onSpawn.
    try {
      await execute(ctx as any);
    } catch {
      // execute may fail due to missing hermes binary / env — that's OK,
      // we only care that runChildProcess was called with onSpawn.
    }

    const mocked = vi.mocked(serverUtils.runChildProcess);
    expect(mocked.mock.calls.length).toBeGreaterThan(0);
    const lastCall = mocked.mock.calls[mocked.mock.calls.length - 1];
    const opts = lastCall[3] as Record<string, unknown>;
    expect(opts.onSpawn).toBe(onSpawn);
  });

  it("keeps wake data in the prompt and drops configured JSON env copies", async () => {
    const { ctx } = makeCtx({ env: { PAPERCLIP_WAKE_PAYLOAD_JSON: "stale configured wake" } });
    const wake = { reason: "issue_assigned", issue: { id: "issue-1", description: "Current task brief" } };
    await execute({ ...ctx, context: { ...ctx.context, paperclipWake: wake } } as any);
    const call = vi.mocked(serverUtils.runChildProcess).mock.calls.at(-1)!;
    expect(call[3].env).not.toHaveProperty("PAPERCLIP_WAKE_PAYLOAD_JSON");
    expect(call[2]).toContainEqual(expect.stringContaining("Current task brief"));
  });

  it("launches in the assigned task workspace when no cwd was configured", async () => {
    const { ctx } = makeCtx();
    await execute({ ...ctx, context: { ...ctx.context, paperclipWorkspace: { cwd: "/private/qa/agent-workspace" } } } as any);
    expect(vi.mocked(serverUtils.runChildProcess).mock.calls.at(-1)![3].cwd).toBe("/private/qa/agent-workspace");
  });

  it("preserves an explicitly configured cwd", async () => {
    const { ctx } = makeCtx({ cwd: "/private/qa/configured-workspace" });
    await execute({ ...ctx, context: { ...ctx.context, paperclipWorkspace: { cwd: "/private/qa/agent-workspace" } } } as any);
    expect(vi.mocked(serverUtils.runChildProcess).mock.calls.at(-1)![3].cwd).toBe("/private/qa/configured-workspace");
  });

  it("runChildProcess opts type includes onSpawn", () => {
    // Type-level assertion: if onSpawn were removed from the type,
    // this file would fail to compile. The runtime test above catches
    // the behavioral case; this documents the contract.
    const opts: Parameters<typeof serverUtils.runChildProcess>[3] = {
      cwd: "/tmp",
      env: {},
      timeoutSec: 60,
      graceSec: 5,
      onLog: async () => undefined,
      onSpawn: async () => undefined,
    };
    expect(opts.onSpawn).toBeDefined();
  });

  it("preserves a specific stderr diagnostic for a nonzero exit", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "Error: provider unavailable\n",
      pid: null,
      startedAt: null,
    });

    const { ctx } = makeCtx();
    const result = await execute(ctx as any);

    expect(result.errorMessage).toBe("Error: provider unavailable");
  });

  it("reports the exit code when a nonzero exit has no diagnostic", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
      exitCode: 130,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      pid: null,
      startedAt: null,
    });

    const { ctx } = makeCtx();
    const result = await execute(ctx as any);

    expect(result.errorMessage).toBe("Hermes exited with code 130");
  });

  it("leaves timeout diagnostics to the heartbeat timeout path", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
      exitCode: 143,
      signal: "SIGTERM",
      timedOut: true,
      stdout: "",
      stderr: "",
      pid: null,
      startedAt: null,
    });

    const { ctx } = makeCtx();
    const result = await execute(ctx as any);

    expect(result.errorMessage).toBeUndefined();
  });

  it("does not label signal cancellation as a silent nonzero exit", async () => {
    vi.mocked(serverUtils.runChildProcess).mockResolvedValueOnce({
      exitCode: null,
      signal: "SIGTERM",
      timedOut: false,
      stdout: "",
      stderr: "",
      pid: null,
      startedAt: null,
    });

    const { ctx } = makeCtx();
    const result = await execute(ctx as any);

    expect(result.errorMessage).toBeUndefined();
  });

  it.each(["query-log", "start-log", "partial-write"])(
    "removes real protected prompt resources after setup failure: %s",
    async (failure) => {
      const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      let created: string | undefined;
      let wroteFile = false;
      vi.mocked(fs.mkdtemp).mockImplementation(async (prefix) => {
        created = await real.mkdtemp(prefix);
        return created;
      });
      vi.mocked(fs.writeFile).mockImplementation(async (file, data, options) => {
        // Simulate a write that creates sensitive bytes and then rejects.
        await real.writeFile(file, failure === "partial-write" ? "synthetic partial prompt" : data, options);
        wroteFile = true;
        if (failure === "partial-write") throw new Error("synthetic partial-write failure");
      });
      vi.mocked(fs.rm).mockImplementation(real.rm);
      const { ctx } = makeCtx({ promptTemplate: "{{taskBody}}" });
      const onLog = vi.fn(async (_stream: string, text: string) => {
        if ((failure === "query-log" && text.includes("using protected query file")) ||
            (failure === "start-log" && text.includes("Starting Hermes Agent"))) {
          throw new Error(`synthetic ${failure} failure`);
        }
      });
      try {
        await expect(execute({ ...ctx, onLog, context: { ...ctx.context, taskBody: "synthetic prompt ".repeat(8000) } } as any))
          .rejects.toThrow(`synthetic ${failure} failure`);
        expect(created).toBeDefined();
        expect(wroteFile).toBe(true);
        expect(serverUtils.runChildProcess).not.toHaveBeenCalled();
        await expect(real.access(`${created}/query.txt`)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(real.access(created!)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        // Only synthetic test-owned resources; also runs on the unfixed RED path.
        if (created) await real.rm(created, { recursive: true, force: true });
        vi.mocked(fs.mkdtemp).mockImplementation(async (prefix) => `${prefix}test`);
        vi.mocked(fs.writeFile).mockImplementation(async () => undefined);
        vi.mocked(fs.rm).mockImplementation(async () => undefined);
      }
    },
  );

  it("does not inherit PAPERCLIP_API_KEY without a harness token", async () => {
    const previousApiKey = process.env.PAPERCLIP_API_KEY;
    process.env.PAPERCLIP_API_KEY = "parent-process-key";

    try {
      const { ctx } = makeCtx();
      await execute(ctx as any);

      const mocked = vi.mocked(serverUtils.runChildProcess);
      const lastCall = mocked.mock.calls[mocked.mock.calls.length - 1];
      const opts = lastCall[3] as { env: Record<string, string> };
      expect(opts.env.PAPERCLIP_API_KEY).toBeUndefined();
    } finally {
      if (previousApiKey === undefined) delete process.env.PAPERCLIP_API_KEY;
      else process.env.PAPERCLIP_API_KEY = previousApiKey;
    }
  });
});
