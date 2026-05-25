import * as vscode from "vscode";
import type { SsgClient } from "./ssgClient";

type State = "connecting" | "online" | "offline" | "unauthorized";

export class SsgStatusBar {
  private readonly item: vscode.StatusBarItem;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private onUnauthorized: (() => void) | null = null;

  constructor(private client: SsgClient | null) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
    this.item.command = "ssg.openDashboard";
    this.item.tooltip = "SigmaShake SSG — click to open dashboard";
    this.item.show();
    this.render("connecting", 0);
  }

  start(pollMs: number, onUnauthorized?: () => void): void {
    if (onUnauthorized) this.onUnauthorized = onUnauthorized;
    void this.poll();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, pollMs);
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.item.dispose();
  }

  updateClient(client: SsgClient): void {
    this.client = client;
    void this.poll();
  }

  private async poll(): Promise<void> {
    if (!this.client) {
      this.render("offline", 0);
      return;
    }
    const state = await this.client.probe();
    if (state === "unauthorized") {
      this.render("unauthorized", 0);
      // Surface the one-click fix path. The notifier is idempotent — it
      // only shows the toast once per session, so polling here is fine.
      this.onUnauthorized?.();
      return;
    }
    if (state === "offline") {
      this.render("offline", 0);
      return;
    }
    try {
      const [stats, pending] = await Promise.all([
        this.client.getStats().catch(() => null),
        this.client.getPending().catch(() => []),
      ]);
      if (!stats) {
        this.render("offline", 0);
      } else {
        this.render("online", pending.length, stats.total, stats.blocked);
      }
    } catch {
      this.render("offline", 0);
    }
  }

  private render(state: State, pending: number, total?: number, blocked?: number): void {
    if (state === "connecting") {
      this.item.text = "$(shield) SSG $(sync~spin)";
      this.item.tooltip = "SigmaShake SSG — connecting…";
      this.item.backgroundColor = undefined;
      this.item.command = "ssg.openDashboard";
    } else if (state === "offline") {
      this.item.text = "$(shield) SSG $(circle-slash)";
      this.item.tooltip =
        "SigmaShake SSG — daemon offline. Click to retry. Run `ssg serve` to start it.";
      this.item.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      this.item.command = "ssg.openDashboard";
    } else if (state === "unauthorized") {
      this.item.text = "$(shield) SSG $(key)";
      this.item.tooltip = "SigmaShake SSG — auth failed. Click to fix.";
      this.item.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
      this.item.command = "ssg.showAuthDiagnostics";
    } else {
      const pendingBadge = pending > 0 ? ` $(bell) ${pending}` : "";
      const evalCount = total != null ? ` | ${total.toLocaleString()} evals` : "";
      const blockCount = blocked != null && blocked > 0 ? ` $(x) ${blocked} blocked` : "";
      this.item.text = `$(shield) SSG${pendingBadge}${blockCount}${evalCount}`;
      this.item.tooltip = "SigmaShake SSG — click to open dashboard";
      this.item.backgroundColor =
        pending > 0 ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
      this.item.command = "ssg.openDashboard";
    }
  }
}
