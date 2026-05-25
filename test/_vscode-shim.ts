// Shared `vscode` module shim used by every provider/panel test file.
//
// Why a shared module: `bun:test`'s `mock.module()` is process-global and
// last-write-wins per import resolution, but the FIRST file in
// alphabetical order to register wins for the duration of `bun test test/`
// when modules are cached. Three separate `mock.module('vscode', ...)`
// calls in three test files raced and left some tests with an incomplete
// shim (e.g. missing `Uri.file`, which crashed WorkspaceProvider tests).
// Centralizing the shim guarantees every test file sees the same surface.

// Test-mutable mock config — auth-token.test.ts sets these, the workspace
// shim reads them. Defaults match the extension's prod defaults so other
// tests don't have to think about it.
export const mockConfig: {
  daemonHost: string;
  daemonPort: number;
  pollInterval: number;
  autoStart: boolean;
} = {
  daemonHost: "127.0.0.1",
  daemonPort: 5599,
  pollInterval: 5000,
  autoStart: false,
};

export const vscodeShim = {
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },

  EventEmitter: class {
    private listeners: Array<(arg: unknown) => void> = [];
    event = (fn: (arg: unknown) => void) => {
      this.listeners.push(fn);
      return { dispose: () => {} };
    };
    fire(arg?: unknown): void {
      for (const l of this.listeners) l(arg);
    }
  },

  TreeItem: class {
    constructor(
      public label: string,
      public collapsibleState?: number,
    ) {}
    description?: string;
    tooltip?: unknown;
    iconPath?: unknown;
    contextValue?: string;
    resourceUri?: unknown;
    command?: unknown;
  },

  ThemeIcon: class {
    constructor(
      public id: string,
      public color?: unknown,
    ) {}
  },

  ThemeColor: class {
    constructor(public id: string) {}
  },

  MarkdownString: class {
    constructor(public value: string) {}
  },

  Uri: {
    file: (p: string) => ({ fsPath: p, scheme: "file" }),
    parse: (s: string) => ({ toString: () => s }),
  },

  window: {
    terminals: [] as unknown[],
    createTerminal: () => ({
      show: () => {},
      sendText: () => {},
    }),
    setStatusBarMessage: () => ({ dispose: () => {} }),
    showErrorMessage: (..._args: unknown[]) => Promise.resolve(undefined),
    showInformationMessage: (..._args: unknown[]) => Promise.resolve(undefined),
    showWarningMessage: (..._args: unknown[]) => Promise.resolve(undefined),
    withProgress: async (_opts: unknown, task: (...a: unknown[]) => unknown) =>
      task({ report: () => {} }, { isCancellationRequested: false }),
  },

  ProgressLocation: { Notification: 15, Window: 10, SourceControl: 1 },

  env: {
    openExternal: (_uri: unknown) => Promise.resolve(true),
  },

  commands: {
    executeCommand: () => Promise.resolve(),
  },

  workspace: {
    getConfiguration: () => ({
      get: <T>(key: string, def: T): T => {
        if (key === "daemonHost") return mockConfig.daemonHost as unknown as T;
        if (key === "daemonPort") return mockConfig.daemonPort as unknown as T;
        if (key === "pollInterval") return mockConfig.pollInterval as unknown as T;
        if (key === "autoStart") return mockConfig.autoStart as unknown as T;
        return def;
      },
    }),
  },
};
