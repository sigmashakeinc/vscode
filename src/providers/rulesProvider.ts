import * as vscode from "vscode";
import { asArray, type SsgClient } from "../ssgClient";
import type { Rule } from "../types";

const DECISION_ICON: Record<string, string> = {
  allow: "$(check)",
  block: "$(error)",
  deny: "$(error)",
  log: "$(info)",
  shadow: "$(eye)",
  ask: "$(question)",
  force: "$(arrow-right)",
};

const DECISION_COLOR: Record<string, vscode.ThemeColor | undefined> = {
  block: new vscode.ThemeColor("charts.red"),
  deny: new vscode.ThemeColor("charts.red"),
  allow: new vscode.ThemeColor("charts.green"),
  ask: new vscode.ThemeColor("charts.yellow"),
  log: undefined,
  shadow: undefined,
  force: new vscode.ThemeColor("charts.blue"),
};

export class RuleItem extends vscode.TreeItem {
  constructor(public readonly rule: Rule) {
    super(rule.id, vscode.TreeItemCollapsibleState.None);
    this.contextValue = "rule";
    this.tooltip = rule.message;
    this.description = `${rule.target} · p${rule.priority}`;

    const icon = DECISION_ICON[rule.decision] ?? "$(circle-outline)";
    this.iconPath = new vscode.ThemeIcon(
      icon.replace("$(", "").replace(")", ""),
      DECISION_COLOR[rule.decision],
    );

    if (!rule.enabled) {
      this.label = rule.id;
      this.description = `[disabled] ${this.description}`;
    }

    // Single-click: open the rule's .rules source file when known, otherwise
    // open the dashboard /rules panel so the user can edit/inspect it. Without
    // this, clicking a rule row in the tree did nothing — the most common
    // user complaint about the activity-bar view.
    this.command = rule.source_file
      ? {
          command: "vscode.open",
          title: "Open Rule Source",
          arguments: [vscode.Uri.file(rule.source_file)],
        }
      : {
          command: "ssg.openRulesPanel",
          title: "Open Rules Panel",
        };
  }
}

export class RuleGroupItem extends vscode.TreeItem {
  constructor(
    public readonly sourceFile: string,
    public readonly rules: Rule[],
  ) {
    super(sourceFile || "(no source)", vscode.TreeItemCollapsibleState.Expanded);
    this.contextValue = "ruleGroup";
    this.description = `${rules.length} rule${rules.length === 1 ? "" : "s"}`;
    this.iconPath = new vscode.ThemeIcon("file-code");
  }
}

type RuleTreeItem = RuleItem | RuleGroupItem;

export class RulesProvider implements vscode.TreeDataProvider<RuleTreeItem> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    RuleTreeItem | undefined | undefined
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private rules: Rule[] = [];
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
      this.rules = asArray<Rule>(await this.client.getRules());
    } catch {
      this.rules = [];
    } finally {
      this.loading = false;
      this._onDidChangeTreeData.fire(undefined);
    }
  }

  getTreeItem(element: RuleTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: RuleTreeItem): RuleTreeItem[] {
    if (!element) {
      if (!this.client) return [];
      const groups = new Map<string, Rule[]>();
      for (const rule of this.rules) {
        const key = rule.source_file ?? "";
        const existing = groups.get(key);
        if (existing) {
          existing.push(rule);
        } else {
          groups.set(key, [rule]);
        }
      }
      if (groups.size === 0) return [];
      if (groups.size === 1 && groups.has("")) {
        return (groups.get("") ?? []).map((r) => new RuleItem(r));
      }
      return Array.from(groups.entries()).map(([file, rules]) => new RuleGroupItem(file, rules));
    }
    if (element instanceof RuleGroupItem) {
      return element.rules.map((r) => new RuleItem(r));
    }
    return [];
  }
}
