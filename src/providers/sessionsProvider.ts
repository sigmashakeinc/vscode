import * as vscode from "vscode";
import { asArray, type SsgClient } from "../ssgClient";
import type { SessionSummary } from "../types";

// Codicons by client. Same taxonomy the daemon's adapter system uses, so a
// session's chip mirrors what would appear in the Agents page on the dashboard.
const CLIENT_ICON: Record<string, string> = {
  "claude-code": "sparkle",
  cursor: "edit",
  copilot: "github",
  gemini: "star-full",
  antigravity: "beaker",
  codex: "symbol-misc",
  pi: "pulse",
  generic: "terminal",
};

function pickClientIcon(client: string): string {
  return CLIENT_ICON[client] ?? "terminal";
}

function fmtAgo(epochS: number): string {
  if (!epochS || epochS <= 0) return "";
  const ageS = Math.max(0, Math.floor(Date.now() / 1000) - epochS);
  if (ageS < 60) return `${ageS}s ago`;
  if (ageS < 3600) return `${Math.floor(ageS / 60)}m ago`;
  if (ageS < 86400) return `${Math.floor(ageS / 3600)}h ago`;
  return `${Math.floor(ageS / 86400)}d ago`;
}

// Clamp every counter to ≥0 before display. COUNT(*) at the API never returns
// negative values, but a sign flip anywhere upstream (stale daemon, BigInt
// coercion misfire, serialization edge case) would otherwise propagate to the
// sidebar's "1234 evals" line and the inspector tooltip as "-1234 evals". The
// session-list endpoint is the single source of truth, so we clamp at the
// boundary that hands data to the tree provider.
function nonNeg(value: number | null | undefined): number {
  return typeof value === "number" && value > 0 ? value : 0;
}

export class SessionItem extends vscode.TreeItem {
  constructor(public readonly session: SessionSummary) {
    const label = `${session.client} · ${session.agent_id}`;
    super(label, vscode.TreeItemCollapsibleState.None);
    this.contextValue = "sessionRow";

    const evals = nonNeg(session.evals);
    const allowed = nonNeg(session.allowed);
    const blocked = nonNeg(session.blocked);
    const asked = nonNeg(session.asked);

    const blockPart = blocked > 0 ? ` · ${blocked} blocked` : "";
    const askPart = asked > 0 ? ` · ${asked} ask` : "";
    this.description = `${evals} evals${blockPart}${askPart} · ${fmtAgo(session.ended_at)}`;

    // The "Live" affordance: a green-pulse-equivalent codicon plus a status
    // entry on the tooltip. Closed sessions get a muted history icon.
    this.iconPath = new vscode.ThemeIcon(
      session.is_active ? "broadcast" : pickClientIcon(session.client),
    );

    const dur = nonNeg(session.duration_s);
    const durLabel =
      dur < 60
        ? `${dur}s`
        : dur < 3600
          ? `${Math.floor(dur / 60)}m`
          : `${Math.floor(dur / 3600)}h ${Math.floor((dur % 3600) / 60)}m`;

    const md = new vscode.MarkdownString(
      `**${session.client} · ${session.agent_id}**` +
        (session.is_active ? "\n\n_Live — receiving events_" : "\n\n_Closed_") +
        `\n\n*Session id:* \`${session.session_id ?? "(no id)"}\`` +
        `\n\n*Started:* ${new Date(session.started_at * 1000).toLocaleString()}` +
        `\n\n*Last activity:* ${new Date(session.ended_at * 1000).toLocaleString()}` +
        `\n\n*Duration:* ${durLabel}` +
        `\n\n*Evals:* ${evals.toLocaleString()}` +
        ` · *Allowed:* ${allowed.toLocaleString()}` +
        ` · *Blocked:* ${blocked.toLocaleString()}` +
        ` · *Asked:* ${asked.toLocaleString()}` +
        (session.top_tool ? `\n\n*Top tool:* \`${session.top_tool}\`` : "") +
        (session.top_rule ? `\n\n*Top rule:* \`${session.top_rule}\`` : "") +
        `\n\n_Click to open the session inspector — graph, charts, audit log._`,
    );
    md.isTrusted = true;
    this.tooltip = md;

    // Single-click → open the inspector. The command is wired in extension.ts
    // and receives this SessionItem as its argument.
    this.command = {
      command: "ssg.openSessionInspector",
      title: "Open Session Inspector",
      arguments: [this],
    };
  }
}

export class SessionsProvider implements vscode.TreeDataProvider<SessionItem> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    SessionItem | undefined | undefined
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private sessions: SessionSummary[] = [];
  // In-flight guard — see auditProvider.ts for the rationale. Sessions
  // refreshes on every SSE 'activity-updated' event in addition to the
  // poll timer, so overlap is the rule, not the exception.
  private loading = false;

  constructor(private client: SsgClient | null) {}

  updateClient(client: SsgClient): void {
    this.client = client;
    this.refresh();
  }

  refresh(): void {
    this.load().catch(() => {});
  }

  /** Exposed so the activity bar badge can show "N live" without a tree query. */
  get liveCount(): number {
    return this.sessions.filter((s) => s.is_active).length;
  }

  private async load(): Promise<void> {
    if (!this.client || this.loading) return;
    this.loading = true;
    try {
      this.sessions = asArray<SessionSummary>(await this.client.getSessions(100, 0));
    } catch {
      this.sessions = [];
    } finally {
      this.loading = false;
      this._onDidChangeTreeData.fire(undefined);
    }
  }

  getTreeItem(element: SessionItem): vscode.TreeItem {
    return element;
  }

  getChildren(): SessionItem[] {
    return asArray<SessionSummary>(this.sessions).map((s) => new SessionItem(s));
  }
}
