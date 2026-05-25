#!/usr/bin/env bun
/**
 * sigmashake-vscode — operator / agent CLI.
 *
 * A headless control surface over the local ssg daemon — the same endpoints
 * the VS Code extension uses. Lets an AI agent inspect governance state,
 * pending approvals, and audit log without the VS Code UI.
 * Zero dependencies — argv parsing, fetch, and process only.
 *
 * Config (env):
 *   SSG_DAEMON_HOST  Daemon host (default 127.0.0.1)
 *   SSG_DAEMON_PORT  Daemon port (default 5599)
 *   SSG_TOKEN        Auth token (falls back to ~/.sigmashake/dashboard.token)
 *
 * Usage:
 *   sigmashake-vscode health
 *   sigmashake-vscode status
 *   sigmashake-vscode pending
 *   sigmashake-vscode rules
 *   sigmashake-vscode audit [--limit=N]
 *   sigmashake-vscode --help
 *
 * Exit codes: 0 ok, 1 runtime/HTTP error, 2 usage error.
 */

import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";

const HOST = process.env.SSG_DAEMON_HOST ?? "127.0.0.1";
const PORT = parseInt(process.env.SSG_DAEMON_PORT ?? "5599", 10);
const BASE_URL = `http://${HOST}:${PORT}`;

interface Flags {
  _: string[];
  [key: string]: string | boolean | string[];
}

function parseArgs(argv: string[]): Flags {
  const flags: Flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const eqIdx = key.indexOf("=");
      if (eqIdx !== -1) {
        flags[key.slice(0, eqIdx)] = key.slice(eqIdx + 1);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i++;
        }
      }
    } else {
      flags._.push(arg);
    }
  }
  return flags;
}

function out(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

function fail(message: string, code = 1): never {
  console.error(`error: ${message}`);
  process.exit(code);
}

function getToken(): string {
  if (process.env.SSG_TOKEN) return process.env.SSG_TOKEN;
  const tokenPath = join(homedir(), ".sigmashake", "dashboard.token");
  if (existsSync(tokenPath)) {
    return readFileSync(tokenPath, "utf8").trim();
  }
  return "";
}

function daemonHeaders(): Record<string, string> {
  const token = getToken();
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (token) headers["x-sigmashake-token"] = token;
  return headers;
}

const HELP = `sigmashake-vscode — ssg daemon CLI (VS Code extension surface)

Usage:
  sigmashake-vscode health
  sigmashake-vscode status
  sigmashake-vscode pending
  sigmashake-vscode rules
  sigmashake-vscode audit [--limit=N]
  sigmashake-vscode --help

Env:
  SSG_DAEMON_HOST  Daemon host (default 127.0.0.1)
  SSG_DAEMON_PORT  Daemon port (default 5599)
  SSG_TOKEN        Auth token (falls back to ~/.sigmashake/dashboard.token)`;

async function daemonGet(path: string): Promise<{ ok: boolean; status: number; body: unknown }> {
  const res = await fetch(`${BASE_URL}${path}`, { headers: daemonHeaders() });
  const text = await res.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = text; }
  return { ok: res.ok, status: res.status, body };
}

async function cmdHealth(): Promise<void> {
  const r = await daemonGet("/api/health");
  out({ command: "health", ...r });
  if (!r.ok) process.exit(1);
}

async function cmdStatus(): Promise<void> {
  const r = await daemonGet("/api/json/daemon-status");
  out({ command: "status", ...r });
  if (!r.ok) process.exit(1);
}

async function cmdPending(): Promise<void> {
  const r = await daemonGet("/api/json/pending");
  out({ command: "pending", ...r });
  if (!r.ok) process.exit(1);
}

async function cmdRules(): Promise<void> {
  const r = await daemonGet("/api/json/rules");
  out({ command: "rules", ...r });
  if (!r.ok) process.exit(1);
}

async function cmdAudit(flags: Flags): Promise<void> {
  const limit = typeof flags.limit === "string" ? parseInt(flags.limit, 10) : 50;
  const r = await daemonGet(`/api/state/activity?limit=${limit}`);
  out({ command: "audit", limit, ...r });
  if (!r.ok) process.exit(1);
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));
  const cmd = flags._[0];

  if (flags.help || cmd === "help") {
    console.log(HELP);
    process.exit(0);
  }
  if (!cmd) {
    console.error(HELP);
    process.exit(2);
  }

  switch (cmd) {
    case "health":
      await cmdHealth();
      break;
    case "status":
      await cmdStatus();
      break;
    case "pending":
      await cmdPending();
      break;
    case "rules":
      await cmdRules();
      break;
    case "audit":
      await cmdAudit(flags);
      break;
    default:
      fail(`unknown command: ${cmd}`, 2);
  }
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
