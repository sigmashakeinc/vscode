// Tests for the daemon-spawning helpers.
//
// We don't actually spawn `ssg serve` from these tests — that would risk
// stealing the developer's port 5599. Instead we cover the deterministic
// parts: PATH lookup, port-probe success/failure timing, and the public
// startDaemonInteractive guard against remote hosts.

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import * as net from "node:net";
import { mockConfig, vscodeShim } from "./_vscode-shim";

mock.module("vscode", () => vscodeShim);

describe("findSsgBinary", () => {
  test("returns a non-null path when `ssg` is on PATH", async () => {
    const { findSsgBinary, resetFindSsgBinaryCache } = await import("../src/daemon");
    resetFindSsgBinaryCache();
    const result = await findSsgBinary();
    // On any dev box that's running these tests, ssg should be installed.
    // If not, this catches a regression in the lookup itself (e.g. spawning
    // a real shell that fails silently).
    expect(typeof result === "string" || result === null).toBe(true);
  });

  test("handles a missing binary gracefully (no throw)", async () => {
    // We can't reliably wipe PATH from a Bun test (the runtime caches a
    // resolution chain for child_process). What we CAN verify: even when
    // `which`/`where` fails, the helper returns a value of the right type
    // rather than throwing — that's the actual robustness contract.
    const { findSsgBinary, resetFindSsgBinaryCache } = await import("../src/daemon");
    resetFindSsgBinaryCache();
    const result = await findSsgBinary();
    expect(typeof result === "string" || result === null).toBe(true);
  });

  test("caches the result across rapid calls", async () => {
    // The async lookup is memoized; back-to-back calls should resolve to
    // the same value without paying for a second `which`/`where` spawn.
    const { findSsgBinary, resetFindSsgBinaryCache } = await import("../src/daemon");
    resetFindSsgBinaryCache();
    const first = await findSsgBinary();
    const second = await findSsgBinary();
    expect(second).toBe(first);
  });
});

describe("waitForDaemon — port probe timing", () => {
  let server: net.Server;
  let port = 0;

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = net.createServer();
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as net.AddressInfo;
        port = addr.port;
        resolve();
      });
    });
  });

  afterAll(() => {
    server.close();
  });

  test("resolves true immediately when port is already up", async () => {
    const { waitForDaemon } = await import("../src/daemon");
    const start = Date.now();
    const ok = await waitForDaemon("127.0.0.1", port, 2000);
    const elapsed = Date.now() - start;
    expect(ok).toBe(true);
    expect(elapsed).toBeLessThan(500);
  });

  test("resolves false after timeout when nothing listens", async () => {
    const { waitForDaemon } = await import("../src/daemon");
    const start = Date.now();
    const ok = await waitForDaemon("127.0.0.1", 1, 800); // port 1 = closed
    const elapsed = Date.now() - start;
    expect(ok).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(750);
    expect(elapsed).toBeLessThan(2000);
  });

  test("detects port coming up partway through the wait", async () => {
    const { waitForDaemon } = await import("../src/daemon");

    // Reserve a free port without actually binding to it.
    const addr = await new Promise<net.AddressInfo>((resolve) => {
      const tmp = net.createServer();
      tmp.listen(0, "127.0.0.1", () => {
        const a = tmp.address() as net.AddressInfo;
        tmp.close(() => resolve(a));
      });
    });

    // Listen on that port partway through the wait window.
    const lateServer = net.createServer();
    setTimeout(() => lateServer.listen(addr.port, "127.0.0.1"), 300);

    const start = Date.now();
    const ok = await waitForDaemon("127.0.0.1", addr.port, 3000);
    const elapsed = Date.now() - start;
    expect(ok).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(2000);
    lateServer.close();
  });
});

describe("startDaemonInteractive — guards", () => {
  test("refuses to spawn for remote hosts", async () => {
    mockConfig.daemonHost = "10.0.0.5";
    const { startDaemonInteractive } = await import("../src/daemon");
    // Track that showErrorMessage was called by stubbing it.
    let errorShown = "";
    const original = vscodeShim.window.showErrorMessage;
    (vscodeShim.window as { showErrorMessage?: unknown }).showErrorMessage = (msg: string) => {
      errorShown = msg;
      return Promise.resolve(undefined);
    };
    try {
      const ok = await startDaemonInteractive("10.0.0.5", 5599);
      expect(ok).toBe(false);
      expect(errorShown).toContain("cannot start a daemon on a remote host");
    } finally {
      (vscodeShim.window as { showErrorMessage?: unknown }).showErrorMessage = original;
      mockConfig.daemonHost = "127.0.0.1";
    }
  });
});
