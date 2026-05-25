export type Decision = "allow" | "block" | "log" | "shadow" | "ask" | "force";
export type Severity = "error" | "warning" | "info";
export type Target = "any" | "execution" | "read" | "write" | "search" | "agent" | "network";

export interface Rule {
  id: string;
  priority: number;
  severity: Severity;
  decision: Decision;
  target: Target;
  message: string;
  enabled: boolean;
  source_file?: string;
  groups?: string[];
}

export interface AuditEntry {
  id: string;
  tool: string;
  input: string;
  rule_id?: string;
  decision: Decision;
  timestamp: number;
  duration_ns?: number;
  source?: string;
  client?: string;
}

export interface PendingApproval {
  id: string;
  tool: string;
  input: string;
  rule_id: string;
  rule_message: string;
  prompt?: string;
  created_at: number;
}

export interface DaemonStatus {
  running: boolean;
  version: string;
  uptime_ms?: number;
  port: number;
}

export interface DaemonHealth {
  status: "ok" | "degraded" | "error";
  rules_count: number;
  pending_count: number;
  version?: string;
}

export interface Stats {
  total: number;
  blocked: number;
  allowed: number;
  pending: number;
}

export interface WorkspaceProject {
  name: string;
  path: string;
  type: "cf-worker" | "bun" | "elixir" | "native" | "unknown";
  description?: string;
  scripts?: Record<string, string>;
}

export interface SessionSummary {
  session_key: string;
  session_id: string | null;
  client: string;
  agent_id: string;
  started_at: number;
  ended_at: number;
  duration_s: number;
  evals: number;
  allowed: number;
  blocked: number;
  asked: number;
  forced: number;
  top_tool: string | null;
  top_rule: string | null;
  is_active: boolean;
}
