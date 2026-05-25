// Live smoke test against a running ssg daemon on 127.0.0.1:5599.
//
// This is the test the v0.1.2 release would have caught — it hits the actual
// daemon (not a mock) and walks every endpoint the extension uses. If the
// daemon contract drifts, this test fails before a release.
//
// Skipped when no daemon is reachable, so it doesn't break CI on machines
// without SSG installed. To force it (and fail loudly if no daemon), set
// `SSG_REQUIRE_LIVE=1` in the environment.

import { beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { SsgClient } from "../src/ssgClient";

function readTokenFile(): string {
  try {
    const raw = fs
      .readFileSync(path.join(os.homedir(), ".sigmashake", "dashboard.token"), "utf8")
      .trim();
    if (!raw) return "";
    try {
      const parsed = JSON.parse(raw) as { token?: string };
      if (typeof parsed?.token === "string") return parsed.token;
    } catch {
      return raw;
    }
    return raw;
  } catch {
    return "";
  }
}

const HOST = process.env.SSG_HOST ?? "127.0.0.1";
const PORT = Number(process.env.SSG_PORT ?? "5599");
// When SSG_TOKEN isn't set, fall back to the canonical token file — same
// path the extension itself uses on localhost. This makes the live smoke
// test usable without env-var prep on any box that has a running daemon.
const TOKEN = process.env.SSG_TOKEN ?? readTokenFile();
const REQUIRE_LIVE = process.env.SSG_REQUIRE_LIVE === "1";

let daemonAlive = false;
let client: SsgClient;

// Quick TCP probe — sub-second on a closed port — so the gate decision
// fits comfortably inside Bun's 5 s hook budget regardless of whether
// the timeout argument on beforeAll() is honored. SsgClient.isAlive()
// would have worked but its underlying HTTP timeout is 8 s, which has
// caused this hook to die with "hook timed out" on machines without a
// daemon. The TCP probe is also cheaper for the daemon and is precisely
// the right question to ask here: "is anything listening on this port".
function probePort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.connect(port, host);
  });
}

beforeAll(async () => {
  client = new SsgClient(HOST, PORT, async () => TOKEN);
  daemonAlive = await probePort(HOST, PORT, 1_000);
  if (!daemonAlive && REQUIRE_LIVE) {
    throw new Error(
      `SSG_REQUIRE_LIVE=1 but no daemon reachable at ${HOST}:${PORT}. ` +
        `Start it with 'ssg serve' before running this test.`,
    );
  }
});

describe("live daemon smoke test", () => {
  const maybe = (name: string, fn: () => Promise<void>) => {
    test(name, async () => {
      if (!daemonAlive) {
        console.log(`  skipped (no daemon at ${HOST}:${PORT})`);
        return;
      }
      await fn();
    });
  };

  maybe("/api/health returns a valid DaemonHealth", async () => {
    const health = await client.getHealth();
    expect(["ok", "degraded", "error"]).toContain(health.status);
    expect(typeof health.rules_count).toBe("number");
    expect(typeof health.pending_count).toBe("number");
  });

  maybe("/api/state/activity returns an array (the v0.1.2 regression)", async () => {
    const audit = await client.getAudit(5);
    expect(Array.isArray(audit)).toBe(true);
    // Critical: .map() must work — the exact thing that crashed in v0.1.2.
    expect(() => audit.map((e) => e.id)).not.toThrow();
  });

  maybe("/api/json/rules returns Rule[] (flattened)", async () => {
    const rules = await client.getRules();
    expect(Array.isArray(rules)).toBe(true);
    // The daemon test fixture has 100+ rules; if we get 0 here we likely
    // failed to unwrap {rulesets} and need to bump the test.
    if (rules.length > 0) {
      expect(rules[0]).toHaveProperty("id");
      expect(rules[0]).toHaveProperty("decision");
      expect(rules[0]).toHaveProperty("target");
    }
  });

  maybe("/api/json/pending returns PendingApproval[]", async () => {
    const pending = await client.getPending();
    expect(Array.isArray(pending)).toBe(true);
    expect(() => pending.map((p) => p.id)).not.toThrow();
  });

  maybe("/api/state/counters returns numeric Stats", async () => {
    const stats = await client.getStats();
    expect(typeof stats.total).toBe("number");
    expect(typeof stats.blocked).toBe("number");
    expect(typeof stats.allowed).toBe("number");
    expect(typeof stats.pending).toBe("number");
  });
});
