import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRYPOINT = join(ROOT, "scripts", "docker-entrypoint.sh");

let fixture: string;
let calls: string;

function writeExecutable(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

function installRuntimeFixture() {
  const services = join(fixture, "services");
  const instance = join(fixture, "instances", "synthetic-instance");
  mkdirSync(services, { recursive: true });
  mkdirSync(instance, { recursive: true });
  writeFileSync(join(instance, ".env"), "SYNTHETIC_FROM_DOTENV=dotenv-value\nSYNTHETIC_PROCESS_WINS=dotenv-value\n", { mode: 0o600 });
  writeExecutable(join(services, "preflight.sh"), `printf '%s\n' preflight >> "${calls}"`);
  for (const name of [
    "apply-python3-symlink.sh",
    "apply-backup-scripts.sh",
    "apply-blocked-dedup-skill-patch.sh",
    "apply-hermes-models-patch.sh",
    "apply-sidecar-allowlist-patch-reva19823.sh",
    "apply-codeburn-cache-warmup.sh",
  ]) {
    writeExecutable(join(services, name), `printf '%s\n' ${name} >> "${calls}"`);
  }
}

function installCommandStubs() {
  writeExecutable(join(fixture, "id"), 'if [ "$1" = "-u" ] && [ "$2" = "node" ]; then echo 0; elif [ "$1" = "-g" ] && [ "$2" = "node" ]; then echo 0; elif [ "$1" = "-u" ]; then echo 0; elif [ "$1" = "-g" ]; then echo 0; else echo 0; fi');
  writeExecutable(join(fixture, "getent"), 'echo "node:x:0:0::/paperclip:/bin/sh"');
  for (const command of ["find", "usermod", "groupmod", "chown"]) {
    writeExecutable(join(fixture, command), `printf '%s %s\\n' ${command} "$*" >> "${calls}"`);
  }
  writeExecutable(join(fixture, "gosu"), 'shift; exec "$@"');
}

async function run(env: Record<string, string> = {}) {
  return execFileAsync("sh", [ENTRYPOINT, "sh", "-c", "printf 'HOOK_ENV=%s,%s,%s\\n' \"$SYNTHETIC_FROM_DOTENV\" \"$SYNTHETIC_PROCESS_WINS\" \"$PAPERCLIP_INSTANCE_ID\""], {
    env: {
      ...process.env,
      PATH: `${fixture}:${process.env.PATH}`,
      PAPERCLIP_HOME: fixture,
      PAPERCLIP_INSTANCE_ID: "synthetic-instance",
      SYNTHETIC_PROCESS_WINS: "process-value",
      ...env,
    },
  });
}

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), "paperclip-runtime-hooks-"));
  calls = join(fixture, "calls.log");
  installRuntimeFixture();
  installCommandStubs();
});

afterEach(() => rmSync(fixture, { recursive: true, force: true }));

describe("docker runtime hooks", () => {
  it("routes the native root/gosu path through the live runtime surface and preserves env precedence", async () => {
    const result = await run();
    const log = existsSync(calls) ? readFileSync(calls, "utf8") : "";
    expect(result.stdout).toContain("HOOK_ENV=dotenv-value,process-value,synthetic-instance");
    expect(log).toContain("preflight");
    expect(log).toContain("apply-codeburn-cache-warmup.sh");
  });

  it("routes the native unprivileged path through the same hook script", async () => {
    writeExecutable(join(fixture, "id"), 'if [ "$1" = "-u" ] || [ "$1" = "-g" ]; then echo 1000; else echo 1000; fi');
    const result = await run({ USER_UID: "1000", USER_GID: "1000" });
    expect(result.stdout).toContain("HOOK_ENV=dotenv-value,process-value,synthetic-instance");
  });
});
