import * as vscode from "vscode";
import { asArray, type SsgClient } from "../ssgClient";
import type { AuditEntry } from "../types";

const DECISION_ICON: Record<string, string> = {
  allow: "check",
  block: "error",
  log: "info",
  shadow: "eye",
  ask: "question",
  force: "arrow-right",
};

const DECISION_COLOR: Record<string, vscode.ThemeColor | undefined> = {
  block: new vscode.ThemeColor("charts.red"),
  allow: new vscode.ThemeColor("charts.green"),
  log: undefined,
  shadow: undefined,
  ask: new vscode.ThemeColor("charts.yellow"),
  force: new vscode.ThemeColor("charts.blue"),
};

// Audit timestamps from the daemon arrive in seconds (UNIX epoch ~1.7e9),
// but some legacy code paths still emit milliseconds (~1.7e12). Auto-detect
// by magnitude so both render correctly — anything below 1e12 is treated
// as seconds and promoted to ms. Without this, every entry on a current
// daemon rendered "482810h ago" because Date.now() (ms) was being differenced
// against a seconds-based timestamp.
function toMs(ts: number): number {
  if (!Number.isFinite(ts) || ts <= 0) return Date.now();
  return ts < 1e12 ? ts * 1000 : ts;
}

function formatRelativeTime(ts: number): string {
  const diffMs = Math.max(0, Date.now() - toMs(ts));
  if (diffMs < 60_000) return `${Math.floor(diffMs / 1000)}s ago`;
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m ago`;
  if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)}h ago`;
  return `${Math.floor(diffMs / 86_400_000)}d ago`;
}

export class AuditItem extends vscode.TreeItem {
  constructor(public readonly entry: AuditEntry) {
    super(entry.tool, vscode.TreeItemCollapsibleState.None);
    this.contextValue = "auditEntry";

    // Same defensive coercion as PendingItem — input is normalized by the
    // client adapter to a string, but render an empty preview rather than
    // crash if drift sneaks a non-string back through.
    const inputStr = typeof entry.input === "string" ? entry.input : String(entry.input ?? "");
    const inputPreview = (() => {
      try {
        const parsed = JSON.parse(inputStr) as Record<string, unknown>;
        const first = Object.values(parsed)[0];
        if (typeof first === "string") return first.slice(0, 60);
      } catch {}
      return inputStr.slice(0, 60);
    })();

    this.description = `${entry.decision} · ${formatRelativeTime(entry.timestamp)}`;
    this.tooltip = new vscode.MarkdownString(
      `**Tool:** ${entry.tool}  \n**Decision:** ${entry.decision}` +
        (entry.rule_id ? `  \n**Rule:** ${entry.rule_id}` : "") +
        `  \n**Input:** \`${inputPreview}\`` +
        (entry.duration_ns ? `  \n**Latency:** ${Math.round(entry.duration_ns / 1e6)}ms` : ""),
    );

    const iconName = DECISION_ICON[entry.decision] ?? "circle-outline";
    this.iconPath = new vscode.ThemeIcon(iconName, DECISION_COLOR[entry.decision]);

    // Single-click: open the dashboard's Audit panel so the user can drill
    // into the full input/output. Without this, audit rows were inert — the
    // tooltip showed a preview but no click target existed.
    this.command = {
      command: "ssg.openAuditPanel",
      title: "Open Audit Panel",
    };
  }
}

export class AuditProvider implements vscode.TreeDataProvider<AuditItem> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    AuditItem | undefined | undefined
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private entries: AuditEntry[] = [];
  // In-flight guard. The poll timer ticks every 5 s, but each refresh() can
  // wait up to 8 s on its HTTP socket. Without this flag a slow daemon
  // would pile up overlapping requests forever and write the last-to-return
  // (not the most recent) into `entries`. RulesProvider has had the same
  // guard from the start.
  private loading = false;

  constructor(private client: SsgClient | null) {}

  updateClient(client: SsgClient): void {
    this.client = client;
    this.refresh();
  }

  refresh(): void {
    this.load().catch(() => {});
  }

  private async load(): Promise<void> {
    if (!this.client || this.loading) return;
    this.loading = true;
    try {
      this.entries = asArray<AuditEntry>(await this.client.getAudit(50));
    } catch {
      this.entries = [];
    } finally {
      this.loading = false;
      this._onDidChangeTreeData.fire(undefined);
    }
  }

  getTreeItem(element: AuditItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: AuditItem): AuditItem[] {
    if (element) return [];
    return asArray<AuditEntry>(this.entries).map((e) => new AuditItem(e));
  }
}
