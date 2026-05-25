// Tests for the file-vs-secret token priority logic in config.ts.
//
// This pins the v0.1.10 fix: a stale token stored in VS Code secret storage
// must NOT shadow the canonical ~/.sigmashake/dashboard.token on localhost.
// Before the fix, the secret store always won and the extension could not
// recover from a stale-token state without an explicit user action.

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mockConfig, vscodeShim } from "./_vscode-shim";

mock.module("vscode", () => vscodeShim);

const sandboxHome = path.join(os.tmpdir(), `ssg-vscode-test-${process.pid}-${Date.now()}`);
const sandboxTokenPath = path.join(sandboxHome, ".sigmashake", "dashboard.token");
const originalHome = process.env.HOME;
const originalUserprofile = process.env.USERPROFILE;

beforeAll(() => {
  fs.mkdirSync(path.dirname(sandboxTokenPath), { recursive: true });
  // os.homedir() reads HOME on POSIX, USERPROFILE on Windows. Setting both
  // before the config module is imported makes DASHBOARD_TOKEN_PATH resolve
  // into our sandbox regardless of platform.
  process.env.HOME = sandboxHome;
  process.env.USERPROFILE = sandboxHome;
});

afterAll(() => {
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  if (originalUserprofile !== undefined) process.env.USERPROFILE = originalUserprofile;
  else delete process.env.USERPROFILE;
  try {
    fs.rmSync(sandboxHome, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
});

beforeEach(() => {
  try {
    fs.unlinkSync(sandboxTokenPath);
  } catch {
    /* missing is fine */
  }
  mockConfig.daemonHost = "127.0.0.1";
  mockConfig.daemonPort = 5599;
});

interface FakeContext {
  secrets: {
    storage: Record<string, string>;
    get(key: string): Promise<string | undefined>;
    store(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
}

function makeContext(initial: Record<string, string> = {}): FakeContext {
  return {
    secrets: {
      storage: { ...initial },
      async get(key: string) {
        return this.storage[key];
      },
      async store(key: string, value: string) {
        this.storage[key] = value;
      },
      async delete(key: string) {
        delete this.storage[key];
      },
    },
  };
}

function writeTokenFile(token: string, createdAt = Date.now()): void {
  fs.writeFileSync(sandboxTokenPath, JSON.stringify({ token, created_at: createdAt }), {
    mode: 0o600,
  });
}

describe("config.getToken — file wins on localhost", () => {
  test("returns file token when no secret stored", async () => {
    const { getToken } = await import("../src/config");
    writeTokenFile("file-uuid-aaaa");
    const ctx = makeContext();
    expect(await getToken(ctx as never)).toBe("file-uuid-aaaa");
  });

  test("file beats stale secret on localhost", async () => {
    const { getToken } = await import("../src/config");
    writeTokenFile("file-uuid-bbbb");
    const ctx = makeContext({ "ssg.authToken": "stale-secret-xxxx" });
    expect(await getToken(ctx as never)).toBe("file-uuid-bbbb");
  });

  test("falls back to secret if file is missing on localhost", async () => {
    const { getToken } = await import("../src/config");
    const ctx = makeContext({ "ssg.authToken": "fallback-secret" });
    expect(await getToken(ctx as never)).toBe("fallback-secret");
  });

  test("falls back to secret if file is empty on localhost", async () => {
    const { getToken } = await import("../src/config");
    fs.writeFileSync(sandboxTokenPath, "");
    const ctx = makeContext({ "ssg.authToken": "fallback-secret-2" });
    expect(await getToken(ctx as never)).toBe("fallback-secret-2");
  });

  test("legacy plain-text token file is honored", async () => {
    const { getToken } = await import("../src/config");
    fs.writeFileSync(sandboxTokenPath, "legacy-bare-uuid");
    const ctx = makeContext();
    expect(await getToken(ctx as never)).toBe("legacy-bare-uuid");
  });

  test("::1 and 0.0.0.0 also treated as localhost", async () => {
    const { getToken, isLocalhost } = await import("../src/config");
    expect(isLocalhost("::1")).toBe(true);
    expect(isLocalhost("[::1]")).toBe(true);
    expect(isLocalhost("0.0.0.0")).toBe(true);
    expect(isLocalhost("LocalHost")).toBe(true);
    writeTokenFile("file-uuid-cccc");
    mockConfig.daemonHost = "::1";
    const ctx = makeContext({ "ssg.authToken": "should-not-win" });
    expect(await getToken(ctx as never)).toBe("file-uuid-cccc");
  });
});

describe("config.getToken — secret wins on remote", () => {
  test("LAN host ignores the local file", async () => {
    const { getToken } = await import("../src/config");
    writeTokenFile("local-file-uuid");
    mockConfig.daemonHost = "192.168.1.50";
    const ctx = makeContext({ "ssg.authToken": "remote-secret" });
    expect(await getToken(ctx as never)).toBe("remote-secret");
  });

  test("hostname ignores the local file", async () => {
    const { getToken, isLocalhost } = await import("../src/config");
    expect(isLocalhost("my-server.tail1234.ts.net")).toBe(false);
    writeTokenFile("local-file-uuid");
    mockConfig.daemonHost = "my-server.tail1234.ts.net";
    const ctx = makeContext({ "ssg.authToken": "tailscale-secret" });
    expect(await getToken(ctx as never)).toBe("tailscale-secret");
  });

  test("empty for remote host with no stored secret", async () => {
    const { getToken } = await import("../src/config");
    writeTokenFile("local-file-uuid");
    mockConfig.daemonHost = "10.0.0.5";
    const ctx = makeContext();
    expect(await getToken(ctx as never)).toBe("");
  });
});

describe("config.clearStoredToken", () => {
  test("removes the stored secret", async () => {
    const { getToken, clearStoredToken } = await import("../src/config");
    const ctx = makeContext({ "ssg.authToken": "to-be-cleared" });
    // Remote host so secret would otherwise win
    mockConfig.daemonHost = "10.0.0.5";
    expect(await getToken(ctx as never)).toBe("to-be-cleared");
    await clearStoredToken(ctx as never);
    expect(await getToken(ctx as never)).toBe("");
  });
});

// Regression coverage for malformed token file shapes — anything we don't
// understand must fail closed (empty string) rather than return the wrong
// value. A previous bug returned `Array.prototype.entries` (a function)
// in place of the audit list; the analogous failure here would be returning
// the raw JSON envelope as a "token" and shipping it in headers.
describe("readDashboardTokenFile — malformed inputs fail closed", () => {
  test("JSON without a .token field returns empty", async () => {
    const { readDashboardTokenFile } = await import("../src/config");
    fs.writeFileSync(sandboxTokenPath, JSON.stringify({ created_at: 123 }));
    expect(readDashboardTokenFile()).toBe("");
  });

  test("JSON with empty .token returns empty", async () => {
    const { readDashboardTokenFile } = await import("../src/config");
    fs.writeFileSync(sandboxTokenPath, JSON.stringify({ token: "", created_at: 123 }));
    expect(readDashboardTokenFile()).toBe("");
  });

  test("JSON with non-string .token returns empty", async () => {
    const { readDashboardTokenFile } = await import("../src/config");
    fs.writeFileSync(sandboxTokenPath, JSON.stringify({ token: 42, created_at: 123 }));
    expect(readDashboardTokenFile()).toBe("");
  });

  test("JSON with null .token returns empty", async () => {
    const { readDashboardTokenFile } = await import("../src/config");
    fs.writeFileSync(sandboxTokenPath, JSON.stringify({ token: null }));
    expect(readDashboardTokenFile()).toBe("");
  });

  test("JSON with .token as a nested object returns empty", async () => {
    const { readDashboardTokenFile } = await import("../src/config");
    fs.writeFileSync(sandboxTokenPath, JSON.stringify({ token: { value: "x" } }));
    expect(readDashboardTokenFile()).toBe("");
  });

  test("whitespace-only file returns empty", async () => {
    const { readDashboardTokenFile } = await import("../src/config");
    fs.writeFileSync(sandboxTokenPath, "   \n\t  \n");
    expect(readDashboardTokenFile()).toBe("");
  });

  test("leading/trailing whitespace around JSON is trimmed", async () => {
    const { readDashboardTokenFile } = await import("../src/config");
    fs.writeFileSync(sandboxTokenPath, `   ${JSON.stringify({ token: "spaced-uuid" })}\n`);
    expect(readDashboardTokenFile()).toBe("spaced-uuid");
  });

  test("directory at the token path returns empty (does not throw)", async () => {
    const { readDashboardTokenFile } = await import("../src/config");
    try {
      fs.unlinkSync(sandboxTokenPath);
    } catch {
      /* fine */
    }
    fs.mkdirSync(sandboxTokenPath, { recursive: true });
    expect(readDashboardTokenFile()).toBe("");
    fs.rmdirSync(sandboxTokenPath);
  });

  test("unreadable file (mode 000) returns empty rather than crashing", async () => {
    if (process.platform === "win32") return; // chmod has no effect on Windows
    const { readDashboardTokenFile } = await import("../src/config");
    fs.writeFileSync(sandboxTokenPath, JSON.stringify({ token: "protected" }));
    fs.chmodSync(sandboxTokenPath, 0o000);
    expect(readDashboardTokenFile()).toBe("");
    fs.chmodSync(sandboxTokenPath, 0o600); // restore so cleanup works
  });
});

// Every request resolves the token through the thunk — no caching at the
// module or client level. This is what makes daemon-side rotations and
// user-driven clears take effect without a window reload.
describe("config.getToken — re-reads on every call", () => {
  test("file change between calls is observed immediately", async () => {
    const { getToken } = await import("../src/config");
    const ctx = makeContext();
    writeTokenFile("token-v1");
    expect(await getToken(ctx as never)).toBe("token-v1");
    writeTokenFile("token-v2");
    expect(await getToken(ctx as never)).toBe("token-v2");
    writeTokenFile("token-v3");
    expect(await getToken(ctx as never)).toBe("token-v3");
  });

  test("secret change between calls is observed immediately on remote", async () => {
    const { getToken } = await import("../src/config");
    mockConfig.daemonHost = "10.0.0.5";
    const ctx = makeContext({ "ssg.authToken": "remote-v1" });
    expect(await getToken(ctx as never)).toBe("remote-v1");
    await ctx.secrets.store("ssg.authToken", "remote-v2");
    expect(await getToken(ctx as never)).toBe("remote-v2");
  });
});

// End-to-end lifecycle that walks the same path a real user would. If
// this test breaks, the sticky-token bug is back.
describe("lifecycle — fresh install through token rotation", () => {
  test("full sequence: file → set secret → rotate file → clear → switch host", async () => {
    const { getToken, setToken, clearStoredToken } = await import("../src/config");
    const ctx = makeContext();

    // Fresh install on localhost: daemon has written its token, no secret stored.
    writeTokenFile("initial-uuid");
    expect(await getToken(ctx as never)).toBe("initial-uuid");

    // User pastes a token by mistake (the original bug entry point).
    await setToken(ctx as never, "mistaken-paste");
    // Pre-0.1.10: this returned 'mistaken-paste'. Now: file still wins.
    expect(await getToken(ctx as never)).toBe("initial-uuid");

    // Daemon rotates after 30 days.
    writeTokenFile("rotated-uuid");
    expect(await getToken(ctx as never)).toBe("rotated-uuid");

    // User clears the stale secret. File still wins, value unchanged.
    await clearStoredToken(ctx as never);
    expect(await getToken(ctx as never)).toBe("rotated-uuid");

    // User reconfigures to point at a remote daemon. Secret is now empty,
    // so the resulting token is empty — the diagnostics command would
    // tell them to paste a remote token.
    mockConfig.daemonHost = "remote-host.example.com";
    expect(await getToken(ctx as never)).toBe("");

    // User pastes the remote token.
    await setToken(ctx as never, "remote-uuid");
    expect(await getToken(ctx as never)).toBe("remote-uuid");

    // Switching back to localhost ignores the remote secret completely.
    mockConfig.daemonHost = "127.0.0.1";
    expect(await getToken(ctx as never)).toBe("rotated-uuid");
  });
});

// Localhost detection: every form a user could plausibly enter (or that
// VS Code's settings UI might pre-populate) must classify as local.
// Anything else MUST be classified as remote — never default to "local"
// for an unknown host, because that would expose the file's contents to
// a remote daemon configuration by mistake.
describe("isLocalhost — exhaustive", () => {
  test.each([
    "127.0.0.1",
    "localhost",
    "LocalHost",
    "LOCALHOST",
    "::1",
    "[::1]",
    "0.0.0.0",
    " 127.0.0.1 ", // settings.json could have trailing space
  ])("classifies %j as local", async (host) => {
    const { isLocalhost } = await import("../src/config");
    expect(isLocalhost(host)).toBe(true);
  });

  test.each([
    "localhost.localdomain", // RFC2606 but not loopback
    "127.0.0.2", // loopback range but not the canonical
    "192.168.1.1",
    "10.0.0.5",
    "my-laptop.local",
    "my-laptop",
    "host.docker.internal",
    "gateway.example.com",
    "fe80::1", // link-local, not loopback
    "127.0.0.1:5599", // host field shouldn't carry the port
    "", // empty
  ])("classifies %j as remote", async (host) => {
    const { isLocalhost } = await import("../src/config");
    expect(isLocalhost(host)).toBe(false);
  });
});
