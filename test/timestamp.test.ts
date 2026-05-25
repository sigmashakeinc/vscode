// Regression test for v0.1.4 — `formatRelativeTime()` must auto-detect
// seconds vs milliseconds. Daemon emits seconds (UNIX epoch ~1.7e9), but
// the function previously treated all timestamps as milliseconds, making
// every audit entry render "482810h ago" on the live daemon.
//
// We can't import `formatRelativeTime` directly because it's not exported,
// but we can construct an AuditItem and read .description. The provider
// imports `vscode` so we have to shim it, the same way provider-smoke does.

import { describe, expect, mock, test } from "bun:test";
import { vscodeShim } from "./_vscode-shim";

mock.module("vscode", () => vscodeShim);
const { AuditItem } = await import("../src/providers/auditProvider");

function makeEntry(timestamp: number) {
  return {
    id: "x",
    tool: "Bash",
    input: "{}",
    decision: "allow" as const,
    timestamp,
  };
}

describe("formatRelativeTime via AuditItem.description", () => {
  test('seconds-epoch timestamp produces a sensible "ago" label (the v0.1.3 bug)', () => {
    // 10 seconds ago in SECONDS.
    const tenSecAgoSec = Math.floor(Date.now() / 1000) - 10;
    const item = new AuditItem(makeEntry(tenSecAgoSec));
    expect(item.description).toContain("allow ·");
    // Was: "482810h ago" — must now be a small number of seconds.
    expect(item.description).toMatch(/allow · \d{1,2}s ago/);
  });

  test("ms-epoch timestamp also works (forward compatibility)", () => {
    const tenSecAgoMs = Date.now() - 10_000;
    const item = new AuditItem(makeEntry(tenSecAgoMs));
    expect(item.description).toMatch(/allow · \d{1,2}s ago/);
  });

  test("minutes window", () => {
    const fiveMinAgoSec = Math.floor(Date.now() / 1000) - 300;
    const item = new AuditItem(makeEntry(fiveMinAgoSec));
    expect(item.description).toMatch(/allow · [4-6]m ago/);
  });

  test("hours window", () => {
    const threeHoursAgoSec = Math.floor(Date.now() / 1000) - 3 * 3600;
    const item = new AuditItem(makeEntry(threeHoursAgoSec));
    expect(item.description).toMatch(/allow · [23]h ago/);
  });

  test("days window (new in v0.1.4)", () => {
    const twoDaysAgoSec = Math.floor(Date.now() / 1000) - 2 * 86400;
    const item = new AuditItem(makeEntry(twoDaysAgoSec));
    expect(item.description).toMatch(/allow · [12]d ago/);
  });

  test("zero/negative/NaN timestamps degrade gracefully (no NaNh ago)", () => {
    for (const ts of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const item = new AuditItem(makeEntry(ts));
      expect(item.description).not.toContain("NaN");
      expect(item.description).toMatch(/allow · \d+(s|m|h|d) ago/);
    }
  });
});
