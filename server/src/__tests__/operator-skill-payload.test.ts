import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const MANIFEST = join(ROOT, "server/src/__tests__/fixtures/operator-skill-payload-manifest.json");

describe("live-only operator skill payload", () => {
  it("preserves exactly the captured live bytes", () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as Array<{ path: string; sha256: string; bytes: number }>;
    expect(manifest).toHaveLength(13);
    for (const entry of manifest) {
      const bytes = readFileSync(join(ROOT, entry.path));
      expect(bytes.byteLength, entry.path).toBe(entry.bytes);
      expect(createHash("sha256").update(bytes).digest("hex"), entry.path).toBe(entry.sha256);
    }
  });
});
