import * as path from "node:path";
import * as vscode from "vscode";
import { asArray, type SsgClient } from "../ssgClient";
import type { WorkspaceProject } from "../types";

// Codicon mapping for the project type chip. The dashboard uses the same
// taxonomy via /api/json/workspace/projects, so keep this list in sync with
// the gov workspace handler.
const TYPE_ICON: Record<WorkspaceProject["type"], string> = {
  "cf-worker": "cloud",
  bun: "rocket",
  elixir: "circuit-board",
  native: "chip",
  unknown: "question",
};

const TYPE_LABEL: Record<WorkspaceProject["type"], string> = {
  "cf-worker": "Cloudflare Worker",
  bun: "Bun / TypeScript",
  elixir: "Elixir",
  native: "Native",
  unknown: "Unknown",
};

export class ProjectItem extends vscode.TreeItem {
  constructor(public readonly project: WorkspaceProject) {
    super(project.name, vscode.TreeItemCollapsibleState.Collapsed);
    this.contextValue = "workspaceProject";
    this.description = TYPE_LABEL[project.type];
    this.tooltip = new vscode.MarkdownString(
      `**${project.name}**` +
        (project.description ? `\n\n${project.description}` : "") +
        `\n\n*Type:* ${TYPE_LABEL[project.type]}` +
        `\n\n*Path:* \`${project.path}\``,
    );
    this.iconPath = new vscode.ThemeIcon(TYPE_ICON[project.type]);
    if (project.path) {
      this.resourceUri = vscode.Uri.file(project.path);
    }
  }
}

export class ScriptItem extends vscode.TreeItem {
  // `command` would shadow TreeItem.command (which is a vscode.Command, used
  // for click handlers), so the shell command is stored as `script`.
  constructor(
    public readonly project: WorkspaceProject,
    public readonly scriptName: string,
    public readonly script: string,
  ) {
    super(scriptName, vscode.TreeItemCollapsibleState.None);
    this.contextValue = "workspaceScript";
    this.description = script;
    this.tooltip = new vscode.MarkdownString(
      `**${scriptName}**\n\n\`${script}\`\n\nClick the inline run icon to execute in a new VS Code terminal.`,
    );
    this.iconPath = new vscode.ThemeIcon("play");
  }
}

type WorkspaceTreeItem = ProjectItem | ScriptItem;

export class WorkspaceProvider implements vscode.TreeDataProvider<WorkspaceTreeItem> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    WorkspaceTreeItem | undefined | undefined
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private projects: WorkspaceProject[] = [];
  // In-flight guard — see auditProvider.ts for the rationale.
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
      // Use the first open workspace folder as the daemon's scan root so the
      // tree shows the editor's monorepo, not whichever subdir the daemon
      // happened to be launched from.
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      this.projects = asArray<WorkspaceProject>(await this.client.getWorkspaceProjects(root));
    } catch {
      this.projects = [];
    } finally {
      this.loading = false;
      this._onDidChangeTreeData.fire(undefined);
    }
  }

  getTreeItem(element: WorkspaceTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: WorkspaceTreeItem): WorkspaceTreeItem[] {
    if (!element) {
      // Top-level: one ProjectItem per workspace project.
      return asArray<WorkspaceProject>(this.projects).map((p) => new ProjectItem(p));
    }
    if (element instanceof ProjectItem) {
      // Children: the project's package.json scripts (when known).
      const scripts = element.project.scripts ?? {};
      return Object.entries(scripts).map(
        ([name, cmd]) => new ScriptItem(element.project, name, cmd),
      );
    }
    return [];
  }
}

// Helper used by the run-script command — opens (or reuses) an integrated
// terminal scoped to the project's path and dispatches the script command.
// Lives here so the command handler can stay short.
export function runScriptInTerminal(item: ScriptItem): void {
  const cwd = item.project.path && item.project.path.length > 0 ? item.project.path : undefined;
  const termName = `SSG · ${item.project.name} · ${item.scriptName}`;
  const existing = vscode.window.terminals.find((t) => t.name === termName);
  const term =
    existing ??
    vscode.window.createTerminal({
      name: termName,
      cwd,
    });
  term.show();
  // We prefer `bun run <script>` when the daemon classifies the project as
  // Bun, otherwise fall back to the raw command from package.json. The user
  // can always edit the command in their terminal before pressing Enter — we
  // don't auto-execute, just send the text and require Enter, so a typo
  // doesn't run unintended.
  const cmd = item.project.type === "bun" ? `bun run ${item.scriptName}` : item.script;
  term.sendText(cmd, false);
  // Friendlier hint than silently waiting:
  void vscode.window.setStatusBarMessage(
    `Loaded "${item.scriptName}" — press Enter in the terminal to run`,
    4000,
  );
}

// When a ProjectItem is clicked, open the project folder in a new VS Code
// window. Same UX as Workspace UI's "Open" button in the SigmaShake Desktop
// app.
export async function openProjectInWindow(item: ProjectItem): Promise<void> {
  if (!item.project.path) return;
  const uri = vscode.Uri.file(item.project.path);
  await vscode.commands.executeCommand("vscode.openFolder", uri, { forceNewWindow: true });
}

// Unused locally but exported so the test harness can verify path-resolution.
export function projectRelativePath(project: WorkspaceProject, ...segments: string[]): string {
  return path.join(project.path, ...segments);
}
