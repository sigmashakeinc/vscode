// ─────────────────────────────────────────────────────────────────────────────
// CRITICAL UX INVARIANT — DO NOT REGRESS
//
// On localhost (127.0.0.1 / localhost / ::1 / 0.0.0.0), the dashboard TOKEN
// FILE at ~/.sigmashake/dashboard.token is AUTHORITATIVE. The VS Code secret
// store is a *fallback only* — consulted when the file is empty or
// unreadable. Reversing this priority (the pre-0.1.10 default) produces a
// sticky-stale-token failure mode: once any value is stored, it shadows the
// canonical file forever and the daemon's real token can never be picked up
// without a manual user action. A fresh install of the extension MUST
// authenticate against a running daemon with zero configuration.
//
// Every change to getToken() / readDashboardTokenFile() / isLocalhost() is
// covered by test/auth-token.test.ts. If you are about to touch this file:
//   1. Run `bun test test/auth-token.test.ts` first to see the contracts.
//   2. Add a new test for whatever behavior you're changing.
//   3. Do NOT add caching here — the per-request thunk in ssgClient.ts
//      depends on getToken() re-reading the file on every call so daemon-
//      side token rotations and user-driven clears propagate without a
//      window reload.
// ─────────────────────────────────────────────────────────────────────────────

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

const TOKEN_SECRET_KEY = "ssg.authToken";

// Daemon writes its dashboard token to this file (mode 0600) on first
// `ssg serve`. The CLI, dashboard, and this extension all read it from
// here so a fresh install Just Works without the user pasting a token.
//
// Resolved lazily so HOME changes at runtime (tests, sandboxes) take
// effect immediately — important for the tests that pin file-vs-secret
// priority logic against a temp sandbox. We honor $HOME / $USERPROFILE
// explicitly because Bun's `os.homedir()` resolves once at boot and
// ignores subsequent env changes.
function homeDir(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? os.homedir();
}
function tokenFilePath(): string {
  return path.join(homeDir(), ".sigmashake", "dashboard.token");
}

export function getConfig(): {
  host: string;
  port: number;
  pollInterval: number;
  autoStart: boolean;
} {
  const cfg = vscode.workspace.getConfiguration("ssg");
  return {
    host: cfg.get<string>("daemonHost", "127.0.0.1"),
    port: cfg.get<number>("daemonPort", 5599),
    pollInterval: cfg.get<number>("pollInterval", 5000),
    autoStart: cfg.get<boolean>("autoStart", false),
  };
}

export function getDaemonUrl(): string {
  const { host, port } = getConfig();
  return `http://${host}:${port}`;
}

// A daemon hostname is "local" when the token file on this filesystem is
// authoritative for it. We deliberately keep this list tight — anything
// else (LAN IP, hostname, *.tailscale.ts.net, etc.) is treated as remote
// and must use a user-supplied token.
export function isLocalhost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]" || h === "0.0.0.0";
}

// Daemon writes either:
//   - JSON: {"token":"<uuid>","created_at":<epoch_ms>}  (current format)
//   - plain text: a bare UUID (legacy)
// Mirror the parser in sigmashake-gov/src/server/router.ts so this extension
// matches whatever shape the daemon emits today.
export function readDashboardTokenFile(): string {
  try {
    const raw = fs.readFileSync(tokenFilePath(), "utf8").trim();
    if (!raw) return "";
    try {
      const parsed = JSON.parse(raw) as { token?: string };
      if (parsed && typeof parsed.token === "string" && parsed.token.length > 0) {
        return parsed.token;
      }
    } catch {
      // Not JSON — treat raw content as legacy plain-text token.
      return raw;
    }
    return "";
  } catch {
    return "";
  }
}

export function dashboardTokenPath(): string {
  return tokenFilePath();
}

// Resolve the token to send with the next request.
//
// **Priority is host-dependent:**
//   - localhost: file wins. The daemon writes it, owns it, and rotates it.
//     A stored secret is only used if the file is unreadable/empty (e.g.
//     the daemon hasn't been started yet on this box).
//   - remote: secret wins. The token file on this machine is irrelevant
//     to a daemon running elsewhere.
//
// Why file-first on localhost: prior versions checked the VS Code secret
// store first, which caused a sticky-token bug — once any value (even a
// stale one) was stored, it shadowed the file forever and the extension
// could not pick up the current daemon token without an explicit user
// "Set Auth Token" action. The file is the canonical source of truth on
// the local machine; the extension should always follow it.
export async function getToken(context: vscode.ExtensionContext): Promise<string> {
  const { host } = getConfig();
  const stored = (await context.secrets.get(TOKEN_SECRET_KEY)) ?? "";

  if (isLocalhost(host)) {
    const fileToken = readDashboardTokenFile();
    if (fileToken) return fileToken;
    return stored;
  }
  if (stored) return stored;
  return "";
}

export async function setToken(context: vscode.ExtensionContext, token: string): Promise<void> {
  await context.secrets.store(TOKEN_SECRET_KEY, token);
}

export async function clearStoredToken(context: vscode.ExtensionContext): Promise<void> {
  await context.secrets.delete(TOKEN_SECRET_KEY);
}

// Interactive token setter. The new design avoids the sticky-token trap
// by clearly distinguishing the two paths a user might want:
//
//   - "Use local daemon token" — clears any stored secret so the extension
//     falls back to ~/.sigmashake/dashboard.token. This is the right answer
//     for almost everyone.
//   - "Paste a token" — for remote daemons or air-gapped boxes where the
//     file isn't reachable.
//
// Returns the resulting effective token (empty string if the user cancels).
export async function promptSetToken(
  context: vscode.ExtensionContext,
): Promise<string | undefined> {
  const { host } = getConfig();
  const local = isLocalhost(host);
  const fileToken = readDashboardTokenFile();

  type Choice = vscode.QuickPickItem & { id: "file" | "paste" | "clear" };
  const items: Choice[] = [];

  if (local) {
    items.push({
      id: "file",
      label: fileToken
        ? "$(file-binary) Use the local daemon token"
        : "$(warning) Local daemon token file is empty",
      description: fileToken
        ? `Reads from ${dashboardTokenPath()}`
        : "Start the daemon with `ssg serve` to generate one",
      detail: "Recommended. Clears any stored secret and follows the daemon as it rotates.",
    });
  }
  items.push({
    id: "paste",
    label: "$(key) Paste a token",
    description: local ? "For remote daemons only" : `Daemon at ${host}`,
    detail: "Stores the token in the VS Code secret store.",
  });
  items.push({
    id: "clear",
    label: "$(trash) Clear stored token",
    description: "Reset auth state",
    detail: local
      ? "Falls back to the local daemon token file."
      : "Disables auth until you paste a new token.",
  });

  const picked = await vscode.window.showQuickPick(items, {
    title: "SigmaShake SSG — Auth Token",
    ignoreFocusOut: true,
  });
  if (!picked) return undefined;

  if (picked.id === "file" || picked.id === "clear") {
    await clearStoredToken(context);
    const effective = await getToken(context);
    return effective;
  }

  // paste
  const input = await vscode.window.showInputBox({
    title: "SigmaShake SSG — Paste Auth Token",
    prompt: "Paste your SSG dashboard token (UUID).",
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => {
      const t = (v ?? "").trim();
      if (!t) return "Token cannot be empty.";
      return null;
    },
  });
  if (input === undefined) return undefined;
  const trimmed = input.trim();
  await setToken(context, trimmed);
  return trimmed;
}
