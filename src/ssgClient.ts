import * as http from "node:http";
import type {
  AuditEntry,
  DaemonHealth,
  DaemonStatus,
  PendingApproval,
  Rule,
  SessionSummary,
  Stats,
  WorkspaceProject,
} from "./types";

// Defensive cast: every list-returning method routes its result through this so
// a future shape drift fails CLOSED (empty list) instead of cascading into a
// "x.map is not a function" TreeDataProvider crash.
//
// Why this matters: prior to v0.1.3 the client read e.g. `res.entries` off
// what the daemon was actually returning as a bare AuditEntry[]. Because
// arrays expose `Array.prototype.entries` as a *method*, `res.entries ?? []`
// returned a Function (truthy → ?? doesn't short-circuit), the provider
// stored that Function in this.entries, and getChildren() crashed with
// "this.entries.map is not a function" on the next refresh.
export function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

// Coerce a tool-call input payload to a stable string representation.
// The daemon is inconsistent: /api/state/activity emits `input` as a
// JSON-encoded string ('{"command":"x"}'), while /api/json/pending emits
// it as a raw object ({command: "x"}). Providers call .slice() on this
// field for tooltips and previews, so a non-string input crashes the
// sidebar with "approval.input.slice is not a function" (the bug
// reported against v0.1.5). This function returns the value unchanged
// if it's already a string, JSON-encodes it otherwise, and falls back
// to the empty string on serializer failures (circular references).
function stringifyInput(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// Distinguishable error subclasses so the extension UI can react differently
// to "daemon unreachable" vs "daemon said no". The status bar surfaces the
// auth case as a separate state with a one-click fix; the network case keeps
// the generic "offline" indicator and retries silently.
export class SsgUnauthorizedError extends Error {
  constructor(
    public readonly statusCode: number,
    message?: string,
  ) {
    super(message ?? `SSG auth rejected (${statusCode})`);
    this.name = "SsgUnauthorizedError";
  }
}

export class SsgNetworkError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "SsgNetworkError";
  }
}

// Token is resolved per-request via a thunk so the client picks up daemon-
// side rotations without needing to be re-constructed. The thunk reads from
// config.ts which prefers ~/.sigmashake/dashboard.token on localhost.
export type TokenProvider = () => Promise<string>;

export class SsgClient {
  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly tokenProvider: TokenProvider,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.tokenProvider();
    return new Promise((resolve, reject) => {
      const payload = body != null ? JSON.stringify(body) : undefined;
      const options: http.RequestOptions = {
        hostname: this.host,
        port: this.port,
        path,
        method,
        headers: {
          ...(token ? { "X-SigmaShake-Token": token } : {}),
          "Content-Type": "application/json",
          Accept: "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      };

      const req = http.request(options, (res) => {
        // Force UTF-8 decoding at the stream layer. Without this, Node
        // emits Buffer chunks at network-MTU boundaries and `.toString()`
        // on a chunk that splits a multi-byte UTF-8 sequence corrupts
        // the byte at the boundary — producing JSON that parses but with
        // mojibake inside string fields (e.g. rule messages, prompts,
        // tool inputs). setEncoding('utf8') makes the stream buffer
        // partial sequences and only emit complete code points.
        res.setEncoding("utf8");
        let data = "";
        res.on("data", (chunk: string) => {
          data += chunk;
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status === 401 || status === 403) {
            reject(
              new SsgUnauthorizedError(
                status,
                `SSG auth rejected (${status}) for ${method} ${path}`,
              ),
            );
            return;
          }
          if (status < 200 || status >= 300) {
            // 5xx, 404, 302 to an auth page, etc. — fail closed rather than
            // try to parse whatever the daemon emitted in the error body.
            // The status-bar logic depends on probe() returning 'offline'
            // for these so it doesn't misclassify a daemon bug as auth.
            reject(
              new SsgNetworkError(
                `SSG API HTTP ${status} for ${method} ${path}: ${data.slice(0, 200)}`,
              ),
            );
            return;
          }
          try {
            resolve(JSON.parse(data) as T);
          } catch {
            reject(new SsgNetworkError(`SSG API parse error (${status}): ${data.slice(0, 200)}`));
          }
        });
      });

      req.on("error", (err) =>
        reject(new SsgNetworkError(`SSG API network error: ${String(err)}`, err)),
      );
      req.setTimeout(8000, () => {
        req.destroy(new SsgNetworkError("SSG API timeout"));
      });

      if (payload) req.write(payload);
      req.end();
    });
  }

  private get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  private post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("POST", path, body ?? {});
  }

  async getDaemonStatus(): Promise<DaemonStatus> {
    return this.get<DaemonStatus>("/api/json/daemon-status");
  }

  // The daemon's /api/health response shape is `{healthy, lastEval, rules, pending}`.
  // We adapt it here to the extension's DaemonHealth interface so consumers
  // (status bar, isAlive) see consistent fields regardless of daemon version.
  async getHealth(): Promise<DaemonHealth> {
    const raw = await this.get<{
      healthy?: boolean;
      status?: "ok" | "degraded" | "error";
      rules?: number;
      rules_count?: number;
      pending?: number;
      pending_count?: number;
      version?: string;
    }>("/api/health");
    return {
      status: raw.status ?? (raw.healthy === false ? "error" : "ok"),
      rules_count: raw.rules_count ?? raw.rules ?? 0,
      pending_count: raw.pending_count ?? raw.pending ?? 0,
      version: raw.version,
    };
  }

  // Daemon shape from /api/state/counters is per-decision-type plus daemon-
  // lifecycle metadata:
  //   {block, allow, ask, log, shadow, force, start, pending, since_ms}
  // `start` counts daemon-start events since `since_ms`, NOT evaluations —
  // an early v0.1.4 adapter mistook it for a total. The real total is the
  // sum of per-decision counters. The extension's Stats interface rolls
  // these up into total/blocked/allowed/pending for the status bar and
  // "SSG: Show Daemon Status" notification.
  async getStats(): Promise<Stats> {
    const raw = await this.get<{
      total?: number;
      blocked?: number;
      allowed?: number;
      pending?: number;
      block?: number;
      allow?: number;
      ask?: number;
      log?: number;
      shadow?: number;
      force?: number;
    }>("/api/state/counters");
    const num = (v: unknown): number => (typeof v === "number" ? v : 0);
    const blocked = num(raw.blocked ?? raw.block);
    const allowed = num(raw.allowed ?? raw.allow);
    // Sum of decision-typed evaluations. We prefer this over the legacy
    // `total` field because the daemon may not emit it; when it does,
    // accept it directly.
    const totalFromSum =
      blocked + allowed + num(raw.ask) + num(raw.log) + num(raw.shadow) + num(raw.force);
    return {
      total: num(raw.total) > 0 ? num(raw.total) : totalFromSum,
      blocked,
      allowed,
      pending: num(raw.pending),
    };
  }

  // Daemon shape: `{files: string[], rulesets: [{file, content, rules: Rule[]}]}`.
  // Older versions or fallbacks may emit `{rules: Rule[]}` or even a bare
  // array — handle all three so the rules sidebar populates regardless.
  async getRules(): Promise<Rule[]> {
    const res = await this.get<unknown>("/api/json/rules");
    if (Array.isArray(res)) return res as Rule[];
    if (res != null && typeof res === "object") {
      const obj = res as { rules?: unknown; rulesets?: Array<{ rules?: unknown }> };
      if (Array.isArray(obj.rules)) return obj.rules as Rule[];
      if (Array.isArray(obj.rulesets)) {
        return obj.rulesets.flatMap((rs) => asArray<Rule>(rs?.rules));
      }
    }
    return [];
  }

  async toggleRule(ruleId: string, enabled: boolean): Promise<void> {
    await this.post("/api/rules/set-enabled", { id: ruleId, enabled });
  }

  async updateRuleDecision(ruleId: string, decision: string): Promise<void> {
    await this.post("/api/rules/update-decision", { id: ruleId, decision });
  }

  async deleteRule(ruleId: string): Promise<void> {
    await this.post("/api/rules/delete", { id: ruleId });
  }

  // Daemon shape: bare AuditEntry[] array. We also accept an envelope
  // `{entries: [...]}` for forward compatibility, and `{rows: [...]}` because
  // the same endpoint emits that shape when called with ?envelope=1.
  //
  // Audit entries emit `input` as a JSON-encoded string already, but we
  // still route through stringifyInput() as defense-in-depth — a future
  // daemon build may unify with /api/json/pending and emit objects here too.
  async getAudit(limit = 50): Promise<AuditEntry[]> {
    const res = await this.get<unknown>(`/api/state/activity?limit=${limit}`);
    let raw: unknown[];
    if (Array.isArray(res)) raw = res;
    else if (res != null && typeof res === "object") {
      const obj = res as { entries?: unknown; rows?: unknown };
      if (Array.isArray(obj.entries)) raw = obj.entries;
      else if (Array.isArray(obj.rows)) raw = obj.rows;
      else return [];
    } else return [];
    return raw.map((entry): AuditEntry => {
      const e = (entry ?? {}) as Partial<AuditEntry> & { input?: unknown };
      return {
        id: e.id ?? "",
        tool: e.tool ?? "",
        input: stringifyInput(e.input),
        rule_id: e.rule_id,
        decision: e.decision ?? "log",
        timestamp: typeof e.timestamp === "number" ? e.timestamp : 0,
        duration_ns: e.duration_ns,
        source: e.source,
        client: e.client,
      };
    });
  }

  // Daemon shape: bare array of {id, ruleId, ruleMessage, prompt, toolCall:{tool,input}}.
  // Normalize to the extension's snake_case PendingApproval interface.
  //
  // CRITICAL: the daemon emits `toolCall.input` as an OBJECT
  // (e.g. {command: "echo test"}), NOT a JSON string. Audit entries, by
  // contrast, emit `input` as a JSON-encoded string. PendingItem and
  // AuditItem both call .slice() on input, which crashes on objects with
  // "approval.input.slice is not a function". We normalize to a string
  // here so the rest of the extension can treat it uniformly.
  async getPending(): Promise<PendingApproval[]> {
    const res = await this.get<unknown>("/api/json/pending");
    const raw = Array.isArray(res)
      ? res
      : asArray<unknown>((res as { pending?: unknown })?.pending);
    return raw.map((entry): PendingApproval => {
      const e = (entry ?? {}) as {
        id?: string;
        ruleId?: string;
        rule_id?: string;
        ruleMessage?: string;
        rule_message?: string;
        prompt?: string | null;
        created_at?: number;
        createdAt?: number;
        toolCall?: { tool?: string; input?: unknown };
        tool?: string;
        input?: unknown;
      };
      const tool = e.toolCall?.tool ?? e.tool ?? "";
      const inputRaw = e.toolCall?.input ?? e.input ?? "";
      const input = stringifyInput(inputRaw);
      return {
        id: e.id ?? "",
        tool,
        input,
        rule_id: e.rule_id ?? e.ruleId ?? "",
        rule_message: e.rule_message ?? e.ruleMessage ?? "",
        prompt: e.prompt ?? undefined,
        created_at: e.created_at ?? e.createdAt ?? Date.now(),
      };
    });
  }

  async decide(id: string, decision: "allow" | "block"): Promise<void> {
    await this.post(`/api/decide/${id}`, { decision });
  }

  async alwaysAllow(id: string): Promise<void> {
    await this.post(`/api/autopilot/always-allow/${id}`, {});
  }

  async alwaysDeny(id: string): Promise<void> {
    await this.post(`/api/autopilot/always-deny/${id}`, {});
  }

  // Daemon emits `{slug, dir, type, description, scripts}` per project,
  // while the extension's WorkspaceProject interface uses `{name, path, ...}`.
  // Normalize here so any future consumer can read `name`/`path` directly.
  //
  // `root` is the absolute path the daemon should scan for `<prefix>-*` siblings.
  // Without it the daemon falls back to its own cwd, which (when serve was run
  // from a subproject) misses the monorepo. The extension passes
  // `vscode.workspace.workspaceFolders[0]` so the tree reflects the editor's
  // open folder, not the daemon's launch directory.
  async getWorkspaceProjects(root?: string): Promise<WorkspaceProject[]> {
    const qs = root ? `?root=${encodeURIComponent(root)}` : "";
    const res = await this.get<unknown>(`/api/json/workspace/projects${qs}`);
    const raw = Array.isArray(res)
      ? res
      : asArray<unknown>((res as { projects?: unknown })?.projects);
    return raw.map((entry): WorkspaceProject => {
      const e = (entry ?? {}) as {
        name?: string;
        slug?: string;
        path?: string;
        dir?: string;
        type?: string;
        description?: string;
        scripts?: Record<string, string>;
      };
      const validType = (t: unknown): WorkspaceProject["type"] =>
        t === "cf-worker" || t === "bun" || t === "elixir" || t === "native" ? t : "unknown";
      return {
        name: e.name ?? e.slug ?? "(unnamed)",
        path: e.path ?? e.dir ?? "",
        type: validType(e.type),
        description: e.description,
        scripts: e.scripts,
      };
    });
  }

  // GET /api/json/sessions/list — daemon emits `{sessions, total, limit, offset}`.
  // Each row's shape matches SessionSummary already (server-side type). Wrap in
  // asArray so a future shape drift fails CLOSED rather than throwing in the
  // sidebar provider.
  async getSessions(limit = 100, offset = 0): Promise<SessionSummary[]> {
    const res = await this.get<unknown>(`/api/json/sessions/list?limit=${limit}&offset=${offset}`);
    if (Array.isArray(res)) return res as SessionSummary[];
    if (res != null && typeof res === "object") {
      const obj = res as { sessions?: unknown };
      if (Array.isArray(obj.sessions)) return obj.sessions as SessionSummary[];
    }
    return [];
  }

  isAlive(): Promise<boolean> {
    return this.getHealth()
      .then(() => true)
      .catch(() => false);
  }

  // Three-state reachability check: 'ok' (healthy), 'unauthorized' (daemon
  // responded but rejected the token), or 'offline' (couldn't reach it).
  // Callers use this to drive the status bar — 'unauthorized' gets its own
  // one-click fix path, distinct from a transient network failure.
  async probe(): Promise<"ok" | "unauthorized" | "offline"> {
    try {
      await this.getHealth();
      return "ok";
    } catch (err) {
      if (err instanceof SsgUnauthorizedError) return "unauthorized";
      return "offline";
    }
  }
}

// asArray is exported inline at its declaration so providers can reuse the
// same defensive coercer without an extra import.
