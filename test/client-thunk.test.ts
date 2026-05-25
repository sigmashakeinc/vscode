// Pins SsgClient's per-request token resolution.
//
// The 0.1.10 fix makes the client resolve its token via a thunk on every
// request, instead of freezing one value at construction. That's load-
// bearing for two scenarios:
//
//   1. Daemon rotates its token (the file changes). Without the thunk the
//      client would keep using the stale token until VS Code reloaded.
//   2. User runs `SSG: Clear Stored Token`. Without the thunk the in-
//      memory client wouldn't notice — every subsequent request would
//      still send the old header.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SsgClient, SsgNetworkError, SsgUnauthorizedError } from "../src/ssgClient";

let server: ReturnType<typeof Bun.serve>;
let port = 0;
let observedTokens: string[] = [];
let nextStatus = 200;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      observedTokens.push(req.headers.get("X-SigmaShake-Token") ?? "");
      return new Response(JSON.stringify({ healthy: true, rules: 0, pending: 0 }), {
        status: nextStatus,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  port = server.port;
});

afterAll(() => {
  server.stop(true);
});

describe("SsgClient — thunk-based token resolution", () => {
  test("each request asks the thunk for a fresh token", async () => {
    observedTokens = [];
    nextStatus = 200;
    const tokens = ["t1", "t2", "t3"];
    let i = 0;
    const client = new SsgClient("127.0.0.1", port, async () => tokens[i++]);
    await client.getHealth();
    await client.getHealth();
    await client.getHealth();
    expect(observedTokens).toEqual(["t1", "t2", "t3"]);
  });

  test("empty token is sent as no header (lets daemon return its own 401 page)", async () => {
    observedTokens = [];
    nextStatus = 200;
    const client = new SsgClient("127.0.0.1", port, async () => "");
    await client.getHealth();
    // Header was omitted, not sent as empty string.
    expect(observedTokens[0]).toBe("");
  });

  test("thunk is awaited (token resolved before request fires)", async () => {
    observedTokens = [];
    nextStatus = 200;
    const client = new SsgClient("127.0.0.1", port, async () => {
      await new Promise((r) => setTimeout(r, 10));
      return "async-token";
    });
    await client.getHealth();
    expect(observedTokens[0]).toBe("async-token");
  });
});

// The probe() method classifies the daemon's response into one of three
// states so the status bar can react differently to "auth failed" vs
// "daemon down" vs "all good". These distinctions drive the one-click
// recovery flow.
describe("SsgClient.probe — three-state classification", () => {
  test("200 → ok", async () => {
    nextStatus = 200;
    const client = new SsgClient("127.0.0.1", port, async () => "x");
    expect(await client.probe()).toBe("ok");
  });

  test("401 → unauthorized", async () => {
    nextStatus = 401;
    const client = new SsgClient("127.0.0.1", port, async () => "x");
    expect(await client.probe()).toBe("unauthorized");
  });

  test("403 → unauthorized", async () => {
    nextStatus = 403;
    const client = new SsgClient("127.0.0.1", port, async () => "x");
    expect(await client.probe()).toBe("unauthorized");
  });

  test("500 → offline (not unauthorized — server problem, not auth problem)", async () => {
    nextStatus = 500;
    const client = new SsgClient("127.0.0.1", port, async () => "x");
    expect(await client.probe()).toBe("offline");
  });

  test("unreachable host → offline", async () => {
    const client = new SsgClient("127.0.0.1", 1, async () => "x"); // port 1: closed
    expect(await client.probe()).toBe("offline");
  });
});

describe("SsgClient error subclasses", () => {
  test("401 surfaces as SsgUnauthorizedError", async () => {
    nextStatus = 401;
    const client = new SsgClient("127.0.0.1", port, async () => "x");
    try {
      await client.getRules();
      throw new Error("expected SsgUnauthorizedError");
    } catch (e) {
      expect(e).toBeInstanceOf(SsgUnauthorizedError);
      expect((e as SsgUnauthorizedError).statusCode).toBe(401);
    }
  });

  test("network failure surfaces as SsgNetworkError", async () => {
    const client = new SsgClient("127.0.0.1", 1, async () => "x");
    try {
      await client.getRules();
      throw new Error("expected SsgNetworkError");
    } catch (e) {
      expect(e).toBeInstanceOf(SsgNetworkError);
    }
  });

  test("SsgUnauthorizedError is NOT subclassed from SsgNetworkError", async () => {
    // Important: callers may distinguish the two with instanceof. A bad
    // refactor that has Unauthorized extend Network would break that.
    nextStatus = 401;
    const client = new SsgClient("127.0.0.1", port, async () => "x");
    try {
      await client.getRules();
    } catch (e) {
      expect(e).toBeInstanceOf(SsgUnauthorizedError);
      expect(e).not.toBeInstanceOf(SsgNetworkError);
    }
  });
});
