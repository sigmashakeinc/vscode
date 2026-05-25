// Smoke test for TreeDataProviders.
//
// Providers depend on the `vscode` module which only exists inside the
// extension host, so we shim the parts the constructor + getChildren touch.
// This is enough to verify the data-flow path that crashed in v0.1.2:
//
//   client.getAudit() returns garbage → provider tries .map → exception
//
// After the fix, the provider must store an empty array and getChildren()
// must return [] without throwing, even when the client somehow returns a
// non-array result.

import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { SsgClient } from "../src/ssgClient";
import type { AuditEntry, PendingApproval, Rule } from "../src/types";
import { vscodeShim } from "./_vscode-shim";

// Register the shim under the bare module specifier the providers import.
mock.module("vscode", () => vscodeShim);

// Imports below this line resolve `vscode` through the shim.
const { AuditProvider, AuditItem } = await import("../src/providers/auditProvider");
const { PendingProvider } = await import("../src/providers/pendingProvider");
const { RulesProvider, RuleItem } = await import("../src/providers/rulesProvider");

// Fake SsgClient: implements only the surface the providers touch, and lets
// each test inject the exact shape that used to crash the real provider.
// We intentionally type the buffers as `unknown` so we can store
// arrays, objects, primitives, or even Array.prototype.entries (a function)
// — every shape the v0.1.2 bug accidentally accepted.
class FakeClient {
  audit: unknown = [];
  pending: unknown = [];
  rules: unknown = [];

  getAudit(): Promise<unknown> {
    return Promise.resolve(this.audit);
  }
  getPending(): Promise<unknown> {
    return Promise.resolve(this.pending);
  }
  getRules(): Promise<unknown> {
    return Promise.resolve(this.rules);
  }
}

// The providers expect a real SsgClient. Cast through `unknown` so the test
// file doesn't need to introduce a structural type override — the methods
// we exercise (getAudit/getPending/getRules) are the only ones touched.
function asClient(fake: FakeClient): SsgClient {
  return fake as unknown as SsgClient;
}

async function flushLoad(provider: { refresh(): void }): Promise<void> {
  provider.refresh();
  // refresh() calls load() asynchronously — drain microtasks twice to settle.
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

describe("AuditProvider smoke", () => {
  let client: FakeClient;
  let provider: InstanceType<typeof AuditProvider>;

  beforeEach(() => {
    client = new FakeClient();
    provider = new AuditProvider(asClient(client));
  });

  test("renders a real audit feed", async () => {
    const entries: AuditEntry[] = [
      { id: "1", tool: "Bash", input: "{}", decision: "allow", timestamp: Date.now() },
      { id: "2", tool: "Read", input: "{}", decision: "allow", timestamp: Date.now() },
    ];
    client.audit = entries;
    await flushLoad(provider);
    const children = provider.getChildren();
    expect(Array.isArray(children)).toBe(true);
    expect(children).toHaveLength(2);
  });

  test("regression: client returns Array.prototype.entries → getChildren() returns []", async () => {
    // This is the *exact* failure mode that shipped in v0.1.2.
    client.audit = [].entries;
    await flushLoad(provider);
    expect(() => provider.getChildren()).not.toThrow();
    expect(provider.getChildren()).toEqual([]);
  });

  test("regression: client returns null → getChildren() returns []", async () => {
    client.audit = null;
    await flushLoad(provider);
    expect(() => provider.getChildren()).not.toThrow();
    expect(provider.getChildren()).toEqual([]);
  });

  test("regression: client returns plain object → getChildren() returns []", async () => {
    client.audit = { entries: [{ id: "1" }] }; // legacy-style wrapper sneaks through
    await flushLoad(provider);
    expect(() => provider.getChildren()).not.toThrow();
    expect(provider.getChildren()).toEqual([]);
  });
});

describe("PendingProvider smoke", () => {
  let client: FakeClient;
  let provider: InstanceType<typeof PendingProvider>;

  beforeEach(() => {
    client = new FakeClient();
    provider = new PendingProvider(asClient(client));
  });

  test("count and getChildren both survive a garbage payload", async () => {
    client.pending = "not an array";
    await flushLoad(provider);
    expect(provider.count).toBe(0);
    expect(provider.getChildren()).toEqual([]);
  });

  test("renders well-formed pending approvals", async () => {
    const items: PendingApproval[] = [
      { id: "p1", tool: "Bash", input: "{}", rule_id: "r1", rule_message: "m", created_at: 1 },
    ];
    client.pending = items;
    await flushLoad(provider);
    expect(provider.count).toBe(1);
    expect(provider.getChildren()).toHaveLength(1);
  });
});

describe("RulesProvider smoke", () => {
  let client: FakeClient;
  let provider: InstanceType<typeof RulesProvider>;

  beforeEach(() => {
    client = new FakeClient();
    provider = new RulesProvider(asClient(client));
  });

  test("renders grouped rules when source_file is set", async () => {
    const rules: Rule[] = [
      {
        id: "r1",
        priority: 1,
        severity: "info",
        decision: "allow",
        target: "any",
        message: "",
        enabled: true,
        source_file: "core.rules",
      },
      {
        id: "r2",
        priority: 1,
        severity: "info",
        decision: "allow",
        target: "any",
        message: "",
        enabled: true,
        source_file: "core.rules",
      },
      {
        id: "r3",
        priority: 1,
        severity: "info",
        decision: "allow",
        target: "any",
        message: "",
        enabled: true,
        source_file: "extras.rules",
      },
    ];
    client.rules = rules;
    await flushLoad(provider);
    const top = provider.getChildren();
    expect(top.length).toBe(2); // two source files → two groups
  });

  test("regression: getRules returns object → getChildren() returns []", async () => {
    client.rules = { rulesets: [] }; // shape that bypassed the unwrap in v0.1.2
    await flushLoad(provider);
    expect(() => provider.getChildren()).not.toThrow();
    expect(provider.getChildren()).toEqual([]);
  });
});

describe("TreeItem click commands", () => {
  // Regression for v0.1.12: clicking a rule / audit row in the activity-bar
  // tree silently did nothing because neither item type set TreeItem.command.
  // The fix wires single-click to open the relevant source/dashboard panel;
  // these assertions pin that contract so a future refactor can't quietly
  // revert it.
  test("RuleItem with source_file → click opens that file", () => {
    const rule = {
      id: "r-1",
      priority: 100,
      severity: "info" as const,
      decision: "allow" as const,
      target: "any" as const,
      message: "",
      enabled: true,
      source_file: "/abs/path/core.rules",
    };
    const item = new RuleItem(rule);
    const cmd = item.command as { command: string; arguments?: unknown[] };
    expect(cmd?.command).toBe("vscode.open");
    expect(Array.isArray(cmd?.arguments)).toBe(true);
    const arg0 = cmd.arguments![0] as { fsPath: string };
    expect(arg0.fsPath).toBe("/abs/path/core.rules");
  });

  test("RuleItem without source_file → click opens the Rules dashboard panel", () => {
    const rule = {
      id: "r-db-only",
      priority: 100,
      severity: "info" as const,
      decision: "allow" as const,
      target: "any" as const,
      message: "",
      enabled: true,
    };
    const item = new RuleItem(rule);
    const cmd = item.command as { command: string };
    expect(cmd?.command).toBe("ssg.openRulesPanel");
  });

  test("AuditItem → click opens the Audit dashboard panel", () => {
    const item = new AuditItem({
      id: "a-1",
      tool: "Bash",
      input: "{}",
      decision: "allow",
      timestamp: Date.now(),
    });
    const cmd = item.command as { command: string };
    expect(cmd?.command).toBe("ssg.openAuditPanel");
  });
});
