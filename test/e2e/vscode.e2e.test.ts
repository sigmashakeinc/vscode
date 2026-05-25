import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
describe("sigmashake-vscode e2e smoke", () => {
  test("daemon.ts exists", () => {
    expect(existsSync(join(ROOT, "src", "daemon.ts"))).toBe(true);
  });
  test("src/providers exists", () => {
    expect(existsSync(join(ROOT, "src/providers"))).toBe(true);
  });
});
