import * as cp from "node:child_process";
import * as vscode from "vscode";
import { isLocalhost } from "./config";

// Locate the `ssg` binary on PATH without blocking the extension host.
// Returns the resolved path or null if not found. The lookup is async
// (cp.execFile, not cp.execFileSync) so it doesn't stall the renderer
// thread; the previous sync implementation was called from notifyOffline()
// every time the offline toast was about to appear, which froze the UI
// briefly on every probe.
//
// Cached with a short TTL because users frequently install/uninstall `ssg`
// while the extension is loaded — a missing binary today might be available
// 60 seconds from now. We honor a positive result for longer than a negative
// one, but in practice the same TTL is fine: spawnDaemon() succeeding will
// have re-warmed the cache.
let cachedPath: string | null | undefined;
let cachedAt = 0;
const FIND_BINARY_TTL_MS = 60_000;

export async function findSsgBinary(): Promise<string | null> {
  if (cachedPath !== undefined && Date.now() - cachedAt < FIND_BINARY_TTL_MS) {
    return cachedPath;
  }
  // `which` works on macOS / Linux; `where` on Windows. We scan PATH via
  // the OS-provided resolver rather than re-implementing the rules so the
  // same code works everywhere (PATHEXT on Windows, symlink resolution on
  // macOS, etc.).
  const which = process.platform === "win32" ? "where" : "which";
  const resolved = await new Promise<string | null>((resolve) => {
    cp.execFile(which, ["ssg"], { encoding: "utf8" }, (err: Error | null, stdout: string) => {
      if (err) return resolve(null);
      const first = (stdout ?? "").split(/\r?\n/)[0]?.trim();
      resolve(first || null);
    });
  });
  cachedPath = resolved;
  cachedAt = Date.now();
  return resolved;
}

// Test-only: drops the cache so the next findSsgBinary() does a fresh probe.
// Exported for the unit tests in test/daemon.test.ts.
export function resetFindSsgBinaryCache(): void {
  cachedPath = undefined;
  cachedAt = 0;
}

// Spawn `ssg serve` detached so it survives the extension reloading or
// VS Code closing. The point is to let users *start* the daemon from
// inside the editor with one click; they keep ownership of its lifecycle
// the same way they would from a shell. We don't capture logs into a
// pseudo-terminal because that creates a visible terminal pane the user
// has to manage; the daemon's own log file is the right place to look.
export interface SpawnResult {
  ok: boolean;
  pid?: number;
  binary?: string;
  error?: string;
}

export async function spawnDaemon(): Promise<SpawnResult> {
  const binary = await findSsgBinary();
  if (!binary) {
    return {
      ok: false,
      error:
        "`ssg` is not on PATH. Install SigmaShake SSG (`npm i -g @sigmashake/ssg`) or SigmaShake Desktop.",
    };
  }
  try {
    const child = cp.spawn(binary, ["serve"], {
      detached: true,
      stdio: "ignore",
      // No `cwd` override — daemon writes ~/.sigmashake/ regardless.
    });
    child.unref();
    return { ok: true, pid: child.pid, binary };
  } catch (err) {
    return { ok: false, binary, error: String(err) };
  }
}

// Poll for the daemon to come up. The daemon's startup takes a moment
// (rule sync, eval daemon spawn). 10s with 500ms polls covers a cold start
// on a slow box; faster boxes will resolve in well under a second.
export async function waitForDaemon(
  host: string,
  port: number,
  timeoutMs = 10_000,
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await probePort(host, port, 500);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function probePort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const net = require("node:net") as typeof import("net");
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

// Public entry: try to start `ssg serve`, then wait for the port to come
// up, then resolve. Surfaces user-visible progress + a clear error path.
// Refuses to spawn for remote daemons — a click in VS Code can't start a
// process on a different machine, so we don't pretend.
export async function startDaemonInteractive(host: string, port: number): Promise<boolean> {
  if (!isLocalhost(host)) {
    void vscode.window.showErrorMessage(
      `SSG: cannot start a daemon on a remote host (${host}). SSH in and run \`ssg serve\` there.`,
    );
    return false;
  }
  const binary = await findSsgBinary();
  if (!binary) {
    const choice = await vscode.window.showErrorMessage(
      "SSG: `ssg` is not on PATH. Install it to start the daemon from VS Code.",
      "Install Instructions",
    );
    if (choice === "Install Instructions") {
      await vscode.env.openExternal(vscode.Uri.parse("https://docs.sigmashake.com/install"));
    }
    return false;
  }

  return await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "SigmaShake SSG: starting daemon…",
      cancellable: false,
    },
    async () => {
      const result = await spawnDaemon();
      if (!result.ok) {
        void vscode.window.showErrorMessage(`SSG: failed to start daemon — ${result.error}`);
        return false;
      }
      const up = await waitForDaemon(host, port);
      if (!up) {
        void vscode.window.showErrorMessage(
          `SSG: daemon process spawned (PID ${result.pid}) but the port ${port} never came up. ` +
            `Check the daemon log at ~/.sigmashake/ for errors.`,
        );
        return false;
      }
      void vscode.window.showInformationMessage(`SSG: daemon running at http://${host}:${port}.`);
      return true;
    },
  );
}
