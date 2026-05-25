// Integration tests for SsgClient against a Bun-served fake daemon.
//
// Each test spins up a tiny HTTP server on a random port, points the client
// at it, and asserts the client returns the correct shape regardless of which
// envelope/bare-array form the daemon emits. The test surface is split across
// the four daemon shape variants seen in production:
//
//   1. Bare array        — the current daemon's audit + pending endpoints
//   2. {rules,rulesets}  — the current daemon's /api/json/rules
//   3. Legacy envelope   — {entries: [...]} / {pending: [...]} / {rules: [...]}
//   4. Garbage / error   — must return [] rather than throw / crash provider
//
// The fourth case is the one that broke v0.1.2. We test it explicitly.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SsgClient } from "../src/ssgClient";

let server: ReturnType<typeof Bun.serve>;
let baseUrl: { host: string; port: number };
let nextResponse: { status: number; body: unknown } = { status: 200, body: [] };

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      const body =
        typeof nextResponse.body === "string"
          ? nextResponse.body
          : JSON.stringify(nextResponse.body);
      return new Response(body, {
        status: nextResponse.status,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  baseUrl = { host: "127.0.0.1", port: server.port };
});

afterAll(() => {
  server.stop(true);
});

function clientFor(): SsgClient {
  return new SsgClient(baseUrl.host, baseUrl.port, async () => "test-token");
}

function setResponse(body: unknown, status = 200): void {
  nextResponse = { status, body };
}

describe("SsgClient.getAudit — production shape", () => {
  test("unwraps a bare array (current daemon contract)", async () => {
    setResponse([
      { id: "a1", tool: "Bash", input: "{}", decision: "allow", timestamp: 1 },
      { id: "a2", tool: "Read", input: "{}", decision: "allow", timestamp: 2 },
    ]);
    const audit = await clientFor().getAudit(50);
    expect(Array.isArray(audit)).toBe(true);
    expect(audit).toHaveLength(2);
    expect(audit[0].id).toBe("a1");
  });

  test("unwraps a legacy {entries} envelope", async () => {
    setResponse({
      entries: [{ id: "b1", tool: "Edit", input: "{}", decision: "log", timestamp: 1 }],
    });
    const audit = await clientFor().getAudit(50);
    expect(audit).toHaveLength(1);
    expect(audit[0].tool).toBe("Edit");
  });

  test("unwraps a {rows} envelope (?envelope=1 daemon mode)", async () => {
    setResponse({
      rows: [{ id: "c1", tool: "Write", input: "{}", decision: "block", timestamp: 1 }],
    });
    const audit = await clientFor().getAudit(50);
    expect(audit).toHaveLength(1);
  });

  test("regression: returns [] for unexpected object", async () => {
    setResponse({ surprise: "sandwich" });
    const audit = await clientFor().getAudit(50);
    expect(audit).toEqual([]);
    expect(() => audit.map((x) => x)).not.toThrow();
  });

  test("regression: returns [] for primitive (the bug that shipped in 0.1.2)", async () => {
    setResponse(null);
    const audit = await clientFor().getAudit(50);
    expect(audit).toEqual([]);
  });

  test("5xx throws SsgNetworkError — providers wrap with .catch(() => []) so the sidebar stays empty but the status bar can react", async () => {
    setResponse({ error: "kaboom" }, 500);
    // The strict status-code check in 0.1.10 distinguishes server errors
    // from successful responses with empty arrays. Providers swallow the
    // throw at their layer (see `audit.refresh()` in auditProvider.ts);
    // probe()/status-bar surface it as 'offline'.
    await expect(clientFor().getAudit(50)).rejects.toThrow();
  });

  test("regression: defends against object-shaped input via stringification", async () => {
    setResponse([
      { id: "a1", tool: "Bash", input: { command: "echo hi" }, decision: "allow", timestamp: 1 },
    ]);
    const audit = await clientFor().getAudit(50);
    expect(typeof audit[0].input).toBe("string");
    expect(audit[0].input).toBe('{"command":"echo hi"}');
    expect(() => audit[0].input.slice(0, 60)).not.toThrow();
  });
});

describe("SsgClient.getRules — production shape", () => {
  test("unwraps {files, rulesets: [{rules}]} (current daemon contract)", async () => {
    setResponse({
      files: ["core.rules"],
      rulesets: [
        {
          file: "core.rules",
          content: "",
          rules: [
            {
              id: "r1",
              priority: 100,
              severity: "error",
              decision: "block",
              target: "execution",
              message: "guard destructive ops",
              enabled: true,
            },
            {
              id: "r2",
              priority: 50,
              severity: "info",
              decision: "log",
              target: "read",
              message: "log reads",
              enabled: true,
            },
          ],
        },
      ],
    });
    const rules = await clientFor().getRules();
    expect(rules).toHaveLength(2);
    expect(rules[0].id).toBe("r1");
  });

  test("unwraps a legacy {rules} envelope", async () => {
    setResponse({
      rules: [
        {
          id: "legacy",
          priority: 1,
          severity: "info",
          decision: "allow",
          target: "any",
          message: "",
          enabled: true,
        },
      ],
    });
    const rules = await clientFor().getRules();
    expect(rules).toHaveLength(1);
    expect(rules[0].id).toBe("legacy");
  });

  test("unwraps a bare Rule[] array", async () => {
    setResponse([
      {
        id: "bare",
        priority: 1,
        severity: "info",
        decision: "allow",
        target: "any",
        message: "",
        enabled: true,
      },
    ]);
    const rules = await clientFor().getRules();
    expect(rules).toHaveLength(1);
  });

  test("returns [] for unknown shape", async () => {
    setResponse({ totally: "unknown" });
    const rules = await clientFor().getRules();
    expect(rules).toEqual([]);
  });

  test("flattens multiple rulesets", async () => {
    setResponse({
      files: ["a.rules", "b.rules"],
      rulesets: [
        {
          file: "a.rules",
          content: "",
          rules: [
            {
              id: "a1",
              priority: 1,
              severity: "info",
              decision: "allow",
              target: "any",
              message: "",
              enabled: true,
            },
          ],
        },
        {
          file: "b.rules",
          content: "",
          rules: [
            {
              id: "b1",
              priority: 1,
              severity: "info",
              decision: "allow",
              target: "any",
              message: "",
              enabled: true,
            },
          ],
        },
      ],
    });
    const rules = await clientFor().getRules();
    expect(rules).toHaveLength(2);
    expect(rules.map((r) => r.id)).toEqual(["a1", "b1"]);
  });
});

describe("SsgClient.getPending — production shape", () => {
  test("normalizes daemon camelCase {toolCall} payload to extension snake_case", async () => {
    setResponse([
      {
        id: "p1",
        ruleId: "rule-block-destructive",
        ruleMessage: "destructive op blocked",
        prompt: "Allow?",
        toolCall: { tool: "Bash", input: '{"command":"redacted"}' },
      },
    ]);
    const pending = await clientFor().getPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: "p1",
      tool: "Bash",
      rule_id: "rule-block-destructive",
      rule_message: "destructive op blocked",
      prompt: "Allow?",
    });
    expect(typeof pending[0].created_at).toBe("number");
  });

  test("accepts flat snake_case shape (legacy fallback)", async () => {
    setResponse([
      {
        id: "p2",
        tool: "Write",
        input: "{}",
        rule_id: "rule-write",
        rule_message: "gated write",
        created_at: 1234,
      },
    ]);
    const pending = await clientFor().getPending();
    expect(pending[0].id).toBe("p2");
    expect(pending[0].rule_message).toBe("gated write");
    expect(pending[0].created_at).toBe(1234);
  });

  test("unwraps legacy {pending} envelope", async () => {
    setResponse({
      pending: [{ id: "p3", toolCall: { tool: "Bash", input: "{}" }, ruleMessage: "m" }],
    });
    const pending = await clientFor().getPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].id).toBe("p3");
  });

  test("returns [] for unexpected shape — never throws", async () => {
    setResponse({ totally: "wrong" });
    const pending = await clientFor().getPending();
    expect(pending).toEqual([]);
  });

  test("returns [] for empty pending queue (the common case)", async () => {
    setResponse([]);
    const pending = await clientFor().getPending();
    expect(pending).toEqual([]);
  });

  test("regression: object-shaped toolCall.input is stringified, not passed through", async () => {
    // The exact bug shipped in v0.1.5: daemon emits
    //   { toolCall: { tool: 'Bash', input: {command: 'echo ...'} } }
    // (an OBJECT, not a JSON string), and PendingItem then crashes calling
    // .slice() on it. The client must stringify so input is always a string.
    setResponse([
      {
        id: "p-obj",
        ruleId: "ask-on-confirm-me",
        ruleMessage: "Manual approval required.",
        prompt: null,
        toolCall: { tool: "Bash", input: { command: "echo confirm-me-test" } },
      },
    ]);
    const pending = await clientFor().getPending();
    expect(pending).toHaveLength(1);
    expect(typeof pending[0].input).toBe("string");
    expect(pending[0].input).toBe('{"command":"echo confirm-me-test"}');
    // The thing that actually crashed in v0.1.5:
    expect(() => pending[0].input.slice(0, 80)).not.toThrow();
  });

  test("regression: null/undefined input becomes empty string", async () => {
    setResponse([
      { id: "p1", ruleId: "r", ruleMessage: "m", toolCall: { tool: "Bash", input: null } },
      { id: "p2", ruleId: "r", ruleMessage: "m", toolCall: { tool: "Bash" } },
    ]);
    const pending = await clientFor().getPending();
    expect(pending[0].input).toBe("");
    expect(pending[1].input).toBe("");
    expect(() => pending[0].input.slice(0, 80)).not.toThrow();
  });
});

describe("SsgClient.getHealth — DaemonHealth adapter", () => {
  test("adapts daemon {healthy, rules, pending} to extension {status, rules_count, pending_count}", async () => {
    setResponse({ healthy: true, rules: 161, pending: 2 });
    const health = await clientFor().getHealth();
    expect(health.status).toBe("ok");
    expect(health.rules_count).toBe(161);
    expect(health.pending_count).toBe(2);
  });

  test("reports degraded daemons accurately", async () => {
    setResponse({ healthy: false, rules: 0, pending: 0 });
    const health = await clientFor().getHealth();
    expect(health.status).toBe("error");
  });

  test("passes through native {status, rules_count, pending_count} shape", async () => {
    setResponse({ status: "degraded", rules_count: 10, pending_count: 0, version: "0.30.0" });
    const health = await clientFor().getHealth();
    expect(health.status).toBe("degraded");
    expect(health.version).toBe("0.30.0");
  });
});

describe("SsgClient.getStats — Stats adapter", () => {
  test("coerces missing fields to 0 instead of NaN/undefined", async () => {
    setResponse({});
    const stats = await clientFor().getStats();
    expect(stats).toEqual({ total: 0, blocked: 0, allowed: 0, pending: 0 });
  });

  test("passes through native shape (total/blocked/allowed/pending)", async () => {
    setResponse({ total: 100, blocked: 5, allowed: 90, pending: 2, extra: "ignored" });
    const stats = await clientFor().getStats();
    expect(stats).toEqual({ total: 100, blocked: 5, allowed: 90, pending: 2 });
  });

  test("adapts daemon per-decision shape — sums decisions, not `start`", async () => {
    // /api/state/counters reality: `start` counts daemon-start events
    // since `since_ms`, NOT evaluations. The total must come from summing
    // per-decision counters. v0.1.4's release candidate used `start` and
    // showed "1 evals" on a daemon that had handled 817 evals; v0.1.5 fixes.
    setResponse({
      block: 7,
      allow: 25,
      ask: 1,
      log: 3,
      shadow: 0,
      force: 0,
      start: 1,
      pending: 2,
      since_ms: 1778877506000,
    });
    const stats = await clientFor().getStats();
    // total = 7 + 25 + 1 + 3 + 0 + 0 = 36 (NOT start=1)
    expect(stats).toEqual({ total: 36, blocked: 7, allowed: 25, pending: 2 });
  });

  test("ignores `start` even when large", async () => {
    setResponse({
      block: 2,
      allow: 815,
      ask: 0,
      log: 0,
      shadow: 0,
      force: 0,
      start: 9999,
      pending: 0,
    });
    const stats = await clientFor().getStats();
    expect(stats.total).toBe(817); // 2 + 815, not 9999
    expect(stats.blocked).toBe(2);
    expect(stats.allowed).toBe(815);
  });
});

describe("SsgClient.getWorkspaceProjects — WorkspaceProject adapter", () => {
  test("adapts daemon {slug, dir, ...} to extension {name, path, ...}", async () => {
    setResponse([
      {
        slug: "sigmashake-gov",
        dir: "/repo/sigmashake-gov",
        type: "bun",
        description: "Governance engine",
        scripts: { test: "bun test" },
      },
      { slug: "sigmashake-web", dir: "/repo/sigmashake-web", type: "cf-worker" },
    ]);
    const projects = await clientFor().getWorkspaceProjects();
    expect(projects).toHaveLength(2);
    expect(projects[0]).toMatchObject({
      name: "sigmashake-gov",
      path: "/repo/sigmashake-gov",
      type: "bun",
      description: "Governance engine",
    });
    expect(projects[1].name).toBe("sigmashake-web");
    expect(projects[1].type).toBe("cf-worker");
  });

  test("passes through native {name, path} shape", async () => {
    setResponse([{ name: "foo", path: "/foo", type: "native" }]);
    const projects = await clientFor().getWorkspaceProjects();
    expect(projects[0].name).toBe("foo");
    expect(projects[0].path).toBe("/foo");
  });

  test('coerces unknown type to "unknown"', async () => {
    setResponse([{ slug: "x", dir: "/x", type: "cobol-on-cogs" }]);
    const projects = await clientFor().getWorkspaceProjects();
    expect(projects[0].type).toBe("unknown");
  });

  test("returns [] when daemon emits empty", async () => {
    setResponse([]);
    const projects = await clientFor().getWorkspaceProjects();
    expect(projects).toEqual([]);
  });
});
