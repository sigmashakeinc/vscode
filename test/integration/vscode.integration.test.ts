import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
describe("sigmashake-vscode integration", () => {
  test("package.json name is sigmashake-ssg", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(pkg.name).toBe("sigmashake-ssg");
  });
  test("wrangler.toml present if CF Worker", () => {
    const w = join(ROOT, "wrangler.toml");
    if (!existsSync(w)) return;
    expect(readFileSync(w, "utf8")).toContain("name");
  });
  test("daemon.ts exists", () => {
    expect(existsSync(join(ROOT, "src", "daemon.ts"))).toBe(true);
  });
});
