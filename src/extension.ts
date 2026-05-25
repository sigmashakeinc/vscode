import * as vscode from "vscode";
import {
  clearStoredToken,
  dashboardTokenPath,
  getConfig,
  getToken,
  isLocalhost,
  promptSetToken,
  readDashboardTokenFile,
} from "./config";
import { findSsgBinary, startDaemonInteractive } from "./daemon";
import { reportBug, sendFeedback } from "./feedback";
import { DashboardPanel } from "./panels/dashboardPanel";
import { AuditProvider } from "./providers/auditProvider";
import { type PendingItem, PendingProvider } from "./providers/pendingProvider";
import { type RuleItem, RulesProvider } from "./providers/rulesProvider";
import { SessionItem, SessionsProvider } from "./providers/sessionsProvider";
import {
  openProjectInWindow,
  ProjectItem,
  runScriptInTerminal,
  ScriptItem,
  WorkspaceProvider,
} from "./providers/workspaceProvider";
import { SseStream } from "./sseStream";
import { SsgClient } from "./ssgClient";
import { SsgStatusBar } from "./statusBar";

let statusBar: SsgStatusBar | null = null;
let sse: SseStream | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let wsTimer: ReturnType<typeof setInterval> | null = null;
let client: SsgClient | null = null;
let output: vscode.OutputChannel | null = null;
let authNoticeShown = false;
let offlineNoticeShown = false;

function _daemonHttpUrl(): string {
  const { host, port } = getConfig();
  return `http://${host}:${port}`;
}

function log(msg: string): void {
  if (!output) return;
  output.appendLine(`[${new Date().toISOString()}] ${msg}`);
}

// Surface an auth failure exactly once per session with one-click actions
// that actually fix it. We don't spam the user — once they pick an action
// (or dismiss the notification), the status bar carries the state.
async function notifyUnauthorized(context: vscode.ExtensionContext): Promise<void> {
  if (authNoticeShown) return;
  authNoticeShown = true;

  const { host } = getConfig();
  const local = isLocalhost(host);
  const fileToken = local ? readDashboardTokenFile() : "";

  const actions: string[] = [];
  if (local && fileToken) actions.push("Use Local Daemon Token");
  actions.push("Set Auth Token…");
  actions.push("Don't Show Again");

  const detail = local
    ? `The daemon at ${host} rejected the stored token. The canonical token lives in ${dashboardTokenPath()}.`
    : `The remote daemon at ${host} rejected the supplied token.`;

  const choice = await vscode.window.showErrorMessage(
    `SigmaShake SSG: authentication failed. ${detail}`,
    ...actions,
  );

  if (choice === "Use Local Daemon Token") {
    await clearStoredToken(context);
    authNoticeShown = false;
    await reconnect(context);
    void vscode.window.showInformationMessage(
      "SSG: cleared stored token. Now using ~/.sigmashake/dashboard.token.",
    );
  } else if (choice === "Set Auth Token…") {
    await vscode.commands.executeCommand("ssg.setToken");
  }
}

async function reconnect(_context: vscode.ExtensionContext): Promise<void> {
  // Reconnect is just re-running activate's connect loop. We expose a
  // module-level pointer that activate() reassigns on each call.
  if (currentConnect) await currentConnect();
}

let currentConnect: (() => Promise<void>) | null = null;

// Offline notice surfaces once when the daemon can't be reached. On
// localhost with `ssg` on PATH we offer a one-click "Start Daemon" path
// — the user shouldn't have to guess whether the daemon is running or
// switch to a terminal to spawn it. Suppressed for `autoStart=false` only
// when the user has explicitly disabled the warning AND we have no actionable
// recovery path (e.g. ssg not on PATH).
async function notifyOffline(
  context: vscode.ExtensionContext,
  host: string,
  port: number,
  autoStart: boolean,
): Promise<void> {
  if (offlineNoticeShown) return;
  const local = isLocalhost(host);
  const canStart = local && (await findSsgBinary()) !== null;

  // Without a recovery path, honor the user's autoStart setting.
  if (!canStart && !autoStart) {
    offlineNoticeShown = true;
    return;
  }
  offlineNoticeShown = true;

  const actions: string[] = [];
  if (canStart) actions.push("Start Daemon");
  actions.push("Retry");
  actions.push("Don't Show Again");

  const message = local
    ? `SigmaShake SSG: daemon not running at ${host}:${port}.`
    : `SigmaShake SSG: daemon at ${host}:${port} is unreachable.`;

  const choice = await vscode.window.showWarningMessage(message, ...actions);

  if (choice === "Start Daemon") {
    const ok = await startDaemonInteractive(host, port);
    if (ok) {
      offlineNoticeShown = false;
      await reconnect(context);
    }
  } else if (choice === "Retry") {
    offlineNoticeShown = false;
    await reconnect(context);
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  output = vscode.window.createOutputChannel("SigmaShake SSG");
  context.subscriptions.push(output);

  const rulesProvider = new RulesProvider(null);
  const pendingProvider = new PendingProvider(null);
  const auditProvider = new AuditProvider(null);
  const workspaceProvider = new WorkspaceProvider(null);
  const sessionsProvider = new SessionsProvider(null);

  vscode.window.registerTreeDataProvider("ssg.rules", rulesProvider);
  vscode.window.registerTreeDataProvider("ssg.pending", pendingProvider);
  vscode.window.registerTreeDataProvider("ssg.audit", auditProvider);
  vscode.window.registerTreeDataProvider("ssg.workspace", workspaceProvider);
  vscode.window.registerTreeDataProvider("ssg.sessions", sessionsProvider);

  statusBar = new SsgStatusBar(null);

  // Thunk passed to client + SSE. Every request resolves the freshest token
  // from config.ts, which on localhost reads ~/.sigmashake/dashboard.token
  // directly — so daemon-side token rotations and fresh-install bootstraps
  // both Just Work without the user touching settings.
  const tokenProvider = () => getToken(context);

  const connect = async (): Promise<void> => {
    const { host, port, pollInterval, autoStart } = getConfig();
    log(`connect: host=${host} port=${port} localhost=${isLocalhost(host)}`);

    client = new SsgClient(host, port, tokenProvider);

    const state = await client.probe();
    log(`probe: ${state}`);
    if (state === "unauthorized") {
      void notifyUnauthorized(context);
    } else if (state === "offline") {
      void notifyOffline(context, host, port, autoStart);
    } else if (state === "ok") {
      authNoticeShown = false;
      offlineNoticeShown = false;
    }

    rulesProvider.updateClient(client);
    pendingProvider.updateClient(client);
    auditProvider.updateClient(client);
    workspaceProvider.updateClient(client);
    sessionsProvider.updateClient(client);
    statusBar?.updateClient(client);

    if (sse) {
      sse.disconnect();
      sse = null;
    }
    sse = new SseStream();
    sse.connect(host, port, tokenProvider, (event) => {
      if (event.type === "activity-updated") {
        auditProvider.refresh();
        sessionsProvider.refresh();
      }
      if (event.type === "counters-updated") statusBar?.updateClient(client!);
      if (event.type === "pending-changed") {
        pendingProvider.refresh();
        statusBar?.updateClient(client!);
      }
    });

    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      rulesProvider.refresh();
      pendingProvider.refresh();
      auditProvider.refresh();
    }, pollInterval);
    // Workspace refresh on a slower cadence (every 4 polls ≈ 20s default).
    if (wsTimer) clearInterval(wsTimer);
    let wsTick = 0;
    wsTimer = setInterval(() => {
      if (wsTick++ % 4 === 0) workspaceProvider.refresh();
    }, pollInterval);

    statusBar?.start(pollInterval, () => notifyUnauthorized(context));
  };
  currentConnect = connect;

  const openExternalDaemonUrl = async (path: string): Promise<void> => {
    const { host, port } = getConfig();
    const token = await getToken(context);
    const tokenQs = token ? `?token=${encodeURIComponent(token)}` : "";
    const url = `http://${host}:${port}${path}${tokenQs}`;
    await vscode.env.openExternal(vscode.Uri.parse(url));
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("ssg.openDashboard", async () => {
      const { host, port } = getConfig();
      const token = await getToken(context);
      DashboardPanel.show(context, host, port, () => getToken(context), token, "/");
    }),

    vscode.commands.registerCommand("ssg.openWorkspace", async () => {
      const { host, port } = getConfig();
      const token = await getToken(context);
      DashboardPanel.show(context, host, port, () => getToken(context), token, "/workspace");
    }),

    vscode.commands.registerCommand("ssg.openRulesPanel", async () => {
      const { host, port } = getConfig();
      const token = await getToken(context);
      DashboardPanel.show(context, host, port, () => getToken(context), token, "/rules");
    }),

    vscode.commands.registerCommand("ssg.openAuditPanel", async () => {
      const { host, port } = getConfig();
      const token = await getToken(context);
      DashboardPanel.show(context, host, port, () => getToken(context), token, "/audit");
    }),

    vscode.commands.registerCommand("ssg.openApprovalsPanel", async () => {
      const { host, port } = getConfig();
      const token = await getToken(context);
      DashboardPanel.show(context, host, port, () => getToken(context), token, "/approvals");
    }),

    vscode.commands.registerCommand("ssg.openDashboardBrowser", () => openExternalDaemonUrl("/")),

    vscode.commands.registerCommand("ssg.refreshWorkspace", () => workspaceProvider.refresh()),
    vscode.commands.registerCommand("ssg.refreshSessions", () => sessionsProvider.refresh()),

    // Top-level "Open Sessions" → embeds the /sessions list page.
    vscode.commands.registerCommand("ssg.openSessions", async () => {
      const { host, port } = getConfig();
      const token = await getToken(context);
      DashboardPanel.show(context, host, port, () => getToken(context), token, "/sessions");
    }),

    // Per-session inspector. Accepts either a SessionItem (from a click on the
    // tree row) or a plain session_key string (from the command palette).
    vscode.commands.registerCommand(
      "ssg.openSessionInspector",
      async (arg?: SessionItem | string) => {
        let key: string | undefined;
        if (typeof arg === "string") {
          key = arg;
        } else if (arg instanceof SessionItem) {
          key = arg.session.session_key;
        } else {
          key = await vscode.window.showInputBox({
            title: "Open SSG session inspector",
            prompt: "Paste a session_key (client:agent_id), e.g. claude-code:0f14035a",
            ignoreFocusOut: true,
          });
        }
        if (!key) return;
        const { host, port } = getConfig();
        const token = await getToken(context);
        DashboardPanel.show(
          context,
          host,
          port,
          () => getToken(context),
          token,
          `/sessions/${encodeURIComponent(key)}`,
        );
      },
    ),
    vscode.commands.registerCommand("ssg.runScript", (item: ScriptItem) => {
      if (item instanceof ScriptItem) runScriptInTerminal(item);
    }),
    vscode.commands.registerCommand("ssg.openProjectFolder", async (item: ProjectItem) => {
      if (item instanceof ProjectItem) await openProjectInWindow(item);
    }),

    vscode.commands.registerCommand("ssg.setToken", async () => {
      const newToken = await promptSetToken(context);
      if (newToken !== undefined) {
        authNoticeShown = false;
        await connect();
        void vscode.window.showInformationMessage("SSG: auth token updated. Reconnecting…");
      }
    }),

    vscode.commands.registerCommand("ssg.startDaemon", async () => {
      const { host, port } = getConfig();
      const ok = await startDaemonInteractive(host, port);
      if (ok) {
        offlineNoticeShown = false;
        authNoticeShown = false;
        await connect();
      }
    }),

    vscode.commands.registerCommand("ssg.clearStoredToken", async () => {
      await clearStoredToken(context);
      authNoticeShown = false;
      await connect();
      const { host } = getConfig();
      if (isLocalhost(host)) {
        void vscode.window.showInformationMessage(
          `SSG: cleared stored token. Now reading ${dashboardTokenPath()}.`,
        );
      } else {
        void vscode.window.showInformationMessage("SSG: cleared stored token.");
      }
    }),

    vscode.commands.registerCommand("ssg.showAuthDiagnostics", async () => {
      const { host, port } = getConfig();
      const local = isLocalhost(host);
      const fileTok = readDashboardTokenFile();
      const effective = await getToken(context);
      const probe = client ? await client.probe() : "offline";
      const lines = [
        "=== SigmaShake SSG — Auth Diagnostics ===",
        `Daemon URL:        http://${host}:${port}`,
        `Host classified:   ${local ? "localhost (file wins)" : "remote (secret wins)"}`,
        `Token file path:   ${dashboardTokenPath()}`,
        `Token file token:  ${fileTok ? `${fileTok.slice(0, 8)}… (len=${fileTok.length})` : "(empty / unreadable)"}`,
        `Effective token:   ${effective ? `${effective.slice(0, 8)}… (len=${effective.length})` : "(none)"}`,
        `Effective source:  ${fileTok && local && effective === fileTok ? "file" : effective ? "secret store" : "NONE"}`,
        `Daemon probe:      ${probe}`,
      ];
      output?.show(true);
      for (const l of lines) log(l);
      void vscode.window.showInformationMessage(
        `SSG: ${probe.toUpperCase()} — see "SigmaShake SSG" output channel for full diagnostics.`,
      );
    }),

    vscode.commands.registerCommand("ssg.refreshRules", () => rulesProvider.refresh()),
    vscode.commands.registerCommand("ssg.refreshPending", () => pendingProvider.refresh()),
    vscode.commands.registerCommand("ssg.refreshAudit", () => auditProvider.refresh()),

    vscode.commands.registerCommand("ssg.toggleRule", async (item: RuleItem) => {
      if (!client || !item?.rule) return;
      const rule = item.rule;
      try {
        await client.toggleRule(rule.id, !rule.enabled);
        rulesProvider.refresh();
      } catch (err) {
        void vscode.window.showErrorMessage(`Failed to toggle rule: ${String(err)}`);
      }
    }),

    vscode.commands.registerCommand("ssg.approveDecision", async (item: PendingItem) => {
      if (!client || !item?.approval) return;
      try {
        await client.decide(item.approval.id, "allow");
        pendingProvider.refresh();
        statusBar?.updateClient(client);
      } catch (err) {
        void vscode.window.showErrorMessage(`Failed to approve: ${String(err)}`);
      }
    }),

    vscode.commands.registerCommand("ssg.denyDecision", async (item: PendingItem) => {
      if (!client || !item?.approval) return;
      try {
        await client.decide(item.approval.id, "block");
        pendingProvider.refresh();
        statusBar?.updateClient(client);
      } catch (err) {
        void vscode.window.showErrorMessage(`Failed to deny: ${String(err)}`);
      }
    }),

    vscode.commands.registerCommand("ssg.alwaysAllow", async (item: PendingItem) => {
      if (!client || !item?.approval) return;
      try {
        await client.alwaysAllow(item.approval.id);
        rulesProvider.refresh();
        pendingProvider.refresh();
        void vscode.window.showInformationMessage(
          `"Always allow" rule saved for ${item.approval.tool}.`,
        );
      } catch (err) {
        void vscode.window.showErrorMessage(`Failed: ${String(err)}`);
      }
    }),

    vscode.commands.registerCommand("ssg.alwaysDeny", async (item: PendingItem) => {
      if (!client || !item?.approval) return;
      try {
        await client.alwaysDeny(item.approval.id);
        rulesProvider.refresh();
        pendingProvider.refresh();
        void vscode.window.showInformationMessage(
          `"Always deny" rule saved for ${item.approval.tool}.`,
        );
      } catch (err) {
        void vscode.window.showErrorMessage(`Failed: ${String(err)}`);
      }
    }),

    vscode.commands.registerCommand("ssg.newRule", () => openExternalDaemonUrl("/rules/new")),

    vscode.commands.registerCommand("ssg.reportBug", () => reportBug(context)),
    vscode.commands.registerCommand("ssg.sendFeedback", () => sendFeedback(context)),

    vscode.commands.registerCommand("ssg.openDocs", async () => {
      await vscode.env.openExternal(vscode.Uri.parse("https://docs.sigmashake.com"));
    }),

    vscode.commands.registerCommand("ssg.openSupport", async () => {
      await vscode.env.openExternal(vscode.Uri.parse("https://sigmashake.com/support"));
    }),

    vscode.commands.registerCommand("ssg.showStatus", async () => {
      if (!client) {
        void vscode.window.showWarningMessage("SSG: not connected. Check daemon port in settings.");
        return;
      }
      try {
        const [status, stats] = await Promise.all([
          client.getDaemonStatus().catch(() => null),
          client.getStats().catch(() => null),
        ]);
        const lines: string[] = ["SigmaShake SSG —"];
        if (status) {
          lines.push(`v${status.version}`);
          lines.push(`port ${status.port}`);
          if (status.uptime_ms != null) {
            lines.push(`up ${Math.round(status.uptime_ms / 1000)}s`);
          }
        }
        if (stats) {
          lines.push(`evals: ${stats.total.toLocaleString()}`);
          lines.push(`blocked: ${stats.blocked.toLocaleString()}`);
          lines.push(`pending: ${stats.pending.toLocaleString()}`);
        }
        void vscode.window.showInformationMessage(lines.join(" | "));
      } catch (err) {
        void vscode.window.showErrorMessage(`SSG daemon unreachable: ${String(err)}`);
      }
    }),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("ssg")) void connect();
    }),
  );

  // Fire-and-forget the initial connect. connect() awaits an HTTP probe
  // with an 8 s socket timeout, so awaiting it here would push activation
  // past VS Code's 5 s budget on any box where the daemon is down — VS Code
  // surfaces that as a "this extension is slow to load" toast. The status
  // bar already shows the connecting → online/offline/unauthorized state
  // and notifyOffline()/notifyUnauthorized() drive the recovery UI, so the
  // user never loses the signal that the probe is happening.
  void connect().catch((err) => log(`initial connect failed: ${String(err)}`));
}

export function deactivate(): void {
  sse?.disconnect();
  if (pollTimer) clearInterval(pollTimer);
  if (wsTimer) clearInterval(wsTimer);
  statusBar?.stop();
  output?.dispose();
}
