import * as crypto from "node:crypto";
import * as vscode from "vscode";

/**
 * Escape an arbitrary string so it can be safely embedded inside a JS string
 * literal (single-quoted). Token values come from `~/.sigmashake/` and from
 * user paste — never directly from the network — but we still want to avoid
 * accidental script breakage if a token contains quotes or newlines.
 */
function jsEscape(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
}

function htmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export type TokenProvider = () => Promise<string>;

export class DashboardPanel {
  static currentPanel: DashboardPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private disposed = false;

  private constructor(
    panel: vscode.WebviewPanel,
    private host: string,
    private port: number,
    private tokenProvider: TokenProvider,
    private token: string,
    private route: string,
  ) {
    this.panel = panel;
    this.panel.webview.html = this.buildHtml();
    this.panel.onDidDispose(() => {
      this.dispose();
    });
    this.panel.onDidChangeViewState(() => {
      // Re-read the token on reveal — picks up daemon-side rotations and
      // cleared stored secrets without forcing the user to close + re-open
      // the dashboard panel. Guarded against no-op rebuilds: every tab
      // switch triggers onDidChangeViewState, and the previous version
      // unconditionally rebuilt the HTML + reloaded the iframe, which was
      // a token read + daemon hit on every Cmd-1/2/3 between editors.
      // refreshHtml() now compares the freshly read token to the cached
      // one and only swaps in new HTML when something actually changed.
      if (this.panel.visible) void this.refreshHtml();
    });
    this.panel.webview.onDidReceiveMessage((msg: { type?: string }) => {
      if (msg?.type === "openSupport") {
        void vscode.env.openExternal(vscode.Uri.parse("https://sigmashake.com/support"));
      } else if (msg?.type === "openDocs") {
        void vscode.env.openExternal(vscode.Uri.parse("https://docs.sigmashake.com"));
      } else if (msg?.type === "reportBug") {
        void vscode.commands.executeCommand("ssg.reportBug");
      } else if (msg?.type === "setToken") {
        void vscode.commands.executeCommand("ssg.setToken");
      } else if (msg?.type === "clearStoredToken") {
        void vscode.commands.executeCommand("ssg.clearStoredToken");
      } else if (msg?.type === "startDaemon") {
        void vscode.commands.executeCommand("ssg.startDaemon");
      }
    });
  }

  private async refreshHtml(): Promise<void> {
    let next = "";
    try {
      next = await this.tokenProvider();
    } catch {
      next = "";
    }
    if (next === this.token) {
      // Nothing changed — skip the HTML rebuild + iframe reload. This is
      // the common case for tab-switch reveal events.
      return;
    }
    this.token = next;
    this.panel.webview.html = this.buildHtml();
  }

  static show(
    _context: vscode.ExtensionContext,
    host: string,
    port: number,
    tokenProvider: TokenProvider,
    initialToken: string,
    route = "/",
  ): DashboardPanel {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;

    if (DashboardPanel.currentPanel) {
      DashboardPanel.currentPanel.host = host;
      DashboardPanel.currentPanel.port = port;
      DashboardPanel.currentPanel.tokenProvider = tokenProvider;
      DashboardPanel.currentPanel.token = initialToken;
      DashboardPanel.currentPanel.route = route;
      DashboardPanel.currentPanel.panel.webview.html = DashboardPanel.currentPanel.buildHtml();
      DashboardPanel.currentPanel.panel.reveal(column);
      return DashboardPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel("ssgDashboard", "SigmaShake SSG", column, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });

    DashboardPanel.currentPanel = new DashboardPanel(
      panel,
      host,
      port,
      tokenProvider,
      initialToken,
      route,
    );
    return DashboardPanel.currentPanel;
  }

  private buildHtml(): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    const origin = `http://${this.host}:${this.port}`;
    const routePath = this.route.startsWith("/") ? this.route : `/${this.route}`;
    const tokenQs = this.token ? `?token=${encodeURIComponent(this.token)}` : "";
    const dashboardUrl = `${origin}${routePath}${tokenQs}`;
    const healthUrl = `${origin}/api/health`;

    const safeDashboardUrl = htmlEscape(dashboardUrl);
    const jsHealthUrl = jsEscape(healthUrl);
    const jsToken = jsEscape(this.token);
    const safePort = String(this.port);
    const safeHost = htmlEscape(this.host);

    return `<!DOCTYPE html>
<html lang="en" style="margin:0;padding:0;height:100%">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="
    default-src 'none';
    frame-src ${origin};
    connect-src ${origin};
    script-src 'nonce-${nonce}';
    style-src 'unsafe-inline';
    img-src ${origin} data:;
  ">
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { background: #1e1e1e; color: #ccc; font-family: var(--vscode-font-family); height: 100vh; display: flex; flex-direction: column; }
    #toolbar { display: flex; align-items: center; gap: 12px; padding: 6px 12px; background: #252526; border-bottom: 1px solid #444; flex-shrink: 0; font-size: 12px; }
    #toolbar strong { color: #e2e8f0; }
    #toolbar .spacer { flex: 1; }
    #toolbar a, #toolbar button { font-size: 12px; color: #4fc3f7; cursor: pointer; text-decoration: none; background: transparent; border: 0; padding: 4px 6px; border-radius: 3px; font-family: inherit; }
    #toolbar a:hover, #toolbar button:hover { background: #094771; text-decoration: none; color: #fff; }
    #frame-wrap { flex: 1; position: relative; }
    iframe { width: 100%; height: 100%; border: none; display: block; background: #1e1e1e; }
    #offline { display: none; flex-direction: column; align-items: center; justify-content: center; height: 100%; gap: 12px; color: #888; padding: 2rem; text-align: center; }
    #offline h2 { color: #ccc; font-size: 18px; }
    #offline p { font-size: 13px; max-width: 460px; line-height: 1.6; }
    #offline code { background: #2d2d30; padding: 2px 6px; border-radius: 3px; font-family: var(--vscode-editor-font-family); }
    #offline button { background: #0e639c; color: white; border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; font-size: 13px; }
    #offline button:hover { background: #1177bb; }
  </style>
</head>
<body>
  <div id="toolbar">
    <span>🛡 <strong>SigmaShake SSG</strong></span>
    <span style="color:#888">${safeHost}:${safePort}</span>
    <span class="spacer"></span>
    <button id="reportBug" type="button" title="Report a bug to SigmaShake support">$(bug) Report a bug</button>
    <button id="openDocs" type="button" title="Open documentation in browser">$(book) Docs</button>
    <a id="openBrowser" href="${safeDashboardUrl}" target="_blank">Open in browser ↗</a>
    <button id="reload" type="button">Reload</button>
  </div>
  <div id="frame-wrap">
    <iframe id="dashboard" src="${safeDashboardUrl}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"></iframe>
    <div id="offline">
      <h2 id="offlineTitle">SSG daemon is not reachable</h2>
      <p id="offlineBody">Make sure <code>ssg serve</code> is running on <strong>${safeHost}:${safePort}</strong>. The extension reads daemon host/port from your VS Code settings (<code>ssg.daemonHost</code>, <code>ssg.daemonPort</code>).</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
        <button id="startDaemonBtn" type="button" style="display:none">Start Daemon</button>
        <button id="retryBtn" type="button">Retry connection</button>
        <button id="setTokenBtn" type="button" style="display:none">Set Auth Token…</button>
        <button id="clearTokenBtn" type="button" style="display:none">Use Local Daemon Token</button>
      </div>
    </div>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const iframe = document.getElementById('dashboard');
    const offline = document.getElementById('offline');
    const title = document.getElementById('offlineTitle');
    const body = document.getElementById('offlineBody');
    const startDaemonBtn = document.getElementById('startDaemonBtn');
    const setTokenBtn = document.getElementById('setTokenBtn');
    const clearTokenBtn = document.getElementById('clearTokenBtn');
    const isLocalhost = ${JSON.stringify(this.host === "127.0.0.1" || this.host === "localhost" || this.host === "::1" || this.host === "[::1]" || this.host === "0.0.0.0")};

    function checkAlive() {
      fetch('${jsHealthUrl}', {
        headers: { 'X-SigmaShake-Token': '${jsToken}' },
        cache: 'no-store',
      }).then(r => {
        if (r.ok) {
          iframe.style.display = 'block';
          offline.style.display = 'none';
        } else if (r.status === 401 || r.status === 403) {
          showUnauthorized();
        } else {
          showOffline();
        }
      }).catch(showOffline);
    }

    function showOffline() {
      iframe.style.display = 'none';
      offline.style.display = 'flex';
      title.textContent = 'SSG daemon is not reachable';
      body.innerHTML = isLocalhost
        ? 'No <code>ssg serve</code> process is listening on <strong>${safeHost}:${safePort}</strong>. Click <em>Start Daemon</em> to spawn it.'
        : 'The daemon at <strong>${safeHost}:${safePort}</strong> is unreachable. Check your <code>ssg.daemonHost</code> setting and SSH into the host to run <code>ssg serve</code>.';
      startDaemonBtn.style.display = isLocalhost ? 'inline-block' : 'none';
      setTokenBtn.style.display = 'none';
      clearTokenBtn.style.display = 'none';
    }

    function showUnauthorized() {
      iframe.style.display = 'none';
      offline.style.display = 'flex';
      title.textContent = 'SSG authentication failed';
      body.innerHTML = 'The daemon at <strong>${safeHost}:${safePort}</strong> rejected the stored token. On localhost the extension auto-reads <code>~/.sigmashake/dashboard.token</code> — clearing the stored secret usually fixes this in one click.';
      startDaemonBtn.style.display = 'none';
      setTokenBtn.style.display = 'inline-block';
      clearTokenBtn.style.display = 'inline-block';
    }

    document.getElementById('retryBtn').addEventListener('click', () => {
      iframe.src = iframe.src;
      iframe.style.display = 'block';
      offline.style.display = 'none';
      setTimeout(checkAlive, 2000);
    });

    document.getElementById('reload').addEventListener('click', () => {
      iframe.src = iframe.src;
    });

    document.getElementById('reportBug').addEventListener('click', () => {
      vscode.postMessage({ type: 'reportBug' });
    });

    document.getElementById('openDocs').addEventListener('click', () => {
      vscode.postMessage({ type: 'openDocs' });
    });

    setTokenBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'setToken' });
    });
    clearTokenBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'clearStoredToken' });
    });
    startDaemonBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'startDaemon' });
    });

    iframe.addEventListener('error', showOffline);
    setTimeout(checkAlive, 1500);
  </script>
</body>
</html>`;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    DashboardPanel.currentPanel = undefined;
    this.panel.dispose();
  }
}
