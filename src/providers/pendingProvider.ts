import * as vscode from "vscode";
import { asArray, type SsgClient } from "../ssgClient";
import type { PendingApproval } from "../types";

export class PendingItem extends vscode.TreeItem {
  constructor(public readonly approval: PendingApproval) {
    super(approval.tool, vscode.TreeItemCollapsibleState.None);
    this.contextValue = "pending";

    // `input` should already be a string after the client adapter normalizes
    // it, but harden against drift — if it ever arrives as an object/number
    // the sidebar must render an empty preview rather than crash with
    // ".slice is not a function".
    const inputStr =
      typeof approval.input === "string" ? approval.input : String(approval.input ?? "");
    const inputPreview = (() => {
      try {
        const parsed = JSON.parse(inputStr) as Record<string, unknown>;
        const first = Object.values(parsed)[0];
        if (typeof first === "string") return first.slice(0, 80);
      } catch {}
      return inputStr.slice(0, 80);
    })();

    this.description = inputPreview;
    this.tooltip = new vscode.MarkdownString(
      `**Rule:** ${approval.rule_message}\n\n**Input:** \`${inputStr.slice(0, 300)}\`` +
        (approval.prompt ? `\n\n**Prompt:** ${approval.prompt}` : ""),
    );
    this.iconPath = new vscode.ThemeIcon("bell", new vscode.ThemeColor("charts.yellow"));
  }
}

export class PendingProvider implements vscode.TreeDataProvider<PendingItem> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    PendingItem | undefined | undefined
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private pending: PendingApproval[] = [];
  // In-flight guard — see auditProvider.ts for the rationale. Pending in
  // particular is triggered by SSE 'pending-changed' events AND the poll
  // timer, so overlapping refreshes are very real here.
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
      this.pending = asArray<PendingApproval>(await this.client.getPending());
    } catch {
      this.pending = [];
    } finally {
      this.loading = false;
      this._onDidChangeTreeData.fire(undefined);
    }
  }

  get count(): number {
    return asArray<PendingApproval>(this.pending).length;
  }

  getTreeItem(element: PendingItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: PendingItem): PendingItem[] {
    if (element) return [];
    return asArray<PendingApproval>(this.pending).map((p) => new PendingItem(p));
  }
}
