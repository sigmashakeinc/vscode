// src/feedback.ts — User-facing bug report / feedback submission.
//
// Collects category, subject, description, and contact email via a multi-step
// VS Code QuickInput. POSTs as multipart/form-data to the local SSG daemon's
// `/api/support/feedback` endpoint, which validates input, attaches a
// diagnostic bundle, and HMAC-forwards the payload to sigmashake-support.
//
// The daemon resolves the user's identity from ~/.sigmashake (the same path
// `ssg auth login` writes to). The dashboard token in the X-SigmaShake-Token
// header only gates local-daemon access; it is not the support-worker bearer.

import * as http from "node:http";
import * as vscode from "vscode";
import { getConfig, getToken } from "./config";

type Category = "issue" | "feature_request" | "question" | "incident";
type Severity = "p1" | "p2" | "p3" | "p4";

interface FeedbackInput {
  category: Category;
  severity: Severity;
  subject: string;
  description: string;
  contactEmail: string;
}

const CATEGORY_LABELS: Array<{ label: string; description: string; value: Category }> = [
  {
    label: "$(bug) Bug Report",
    description: "Something is broken or behaves incorrectly",
    value: "issue",
  },
  {
    label: "$(comment) Feature Request",
    description: "Suggest a new capability",
    value: "feature_request",
  },
  { label: "$(question) Question", description: "Ask how something works", value: "question" },
  { label: "$(flame) Incident", description: "Production-impacting issue", value: "incident" },
];

const SEVERITY_LABELS: Array<{ label: string; description: string; value: Severity }> = [
  {
    label: "$(circle-large-filled) P1 — Critical",
    description: "System unusable, data loss, security incident",
    value: "p1",
  },
  {
    label: "$(circle-filled) P2 — High",
    description: "Major feature broken, no workaround",
    value: "p2",
  },
  {
    label: "$(circle-outline) P3 — Normal",
    description: "Bug with a workaround, or general question",
    value: "p3",
  },
  { label: "$(circle) P4 — Low", description: "Minor inconvenience, polish, request", value: "p4" },
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export async function reportBug(context: vscode.ExtensionContext): Promise<void> {
  await collectAndSend(context, "issue");
}

export async function sendFeedback(context: vscode.ExtensionContext): Promise<void> {
  await collectAndSend(context, null);
}

async function collectAndSend(
  context: vscode.ExtensionContext,
  presetCategory: Category | null,
): Promise<void> {
  // Step 1 — category (skip if preset)
  let category: Category;
  if (presetCategory) {
    category = presetCategory;
  } else {
    const pick = await vscode.window.showQuickPick(CATEGORY_LABELS, {
      title: "SigmaShake SSG — Send Feedback",
      placeHolder: "What kind of feedback?",
      ignoreFocusOut: true,
    });
    if (!pick) return;
    category = pick.value;
  }

  // Step 2 — severity
  const sevPick = await vscode.window.showQuickPick(SEVERITY_LABELS, {
    title: "SigmaShake SSG — Severity",
    placeHolder: "How urgent is this?",
    ignoreFocusOut: true,
  });
  if (!sevPick) return;
  const severity = sevPick.value;

  // Step 3 — subject
  const subject = await vscode.window.showInputBox({
    title: "SigmaShake SSG — Subject",
    prompt: "A short summary (1–200 characters)",
    placeHolder:
      category === "issue" ? "e.g. Pending Approvals sidebar shows stale items" : "Brief summary",
    validateInput: (v) => {
      const t = v.trim();
      if (t.length < 1) return "Subject is required";
      if (t.length > 200) return `Subject too long (${t.length}/200)`;
      return null;
    },
    ignoreFocusOut: true,
  });
  if (subject === undefined) return;

  // Step 4 — description
  const description = await vscode.window.showInputBox({
    title: "SigmaShake SSG — Description",
    prompt:
      "Steps to reproduce, expected vs. actual behavior, and any relevant rule IDs (10–10000 characters)",
    placeHolder: "What happened? What did you expect?",
    validateInput: (v) => {
      const t = v.trim();
      if (t.length < 10) return `Description too short (${t.length}/10 minimum)`;
      if (t.length > 10_000) return `Description too long (${t.length}/10000)`;
      return null;
    },
    ignoreFocusOut: true,
  });
  if (description === undefined) return;

  // Step 5 — contact email (remember it for future submissions)
  const lastEmail = context.globalState.get<string>("ssg.feedbackEmail", "");
  const contactEmail = await vscode.window.showInputBox({
    title: "SigmaShake SSG — Contact Email",
    prompt: "We will reply here. Stored locally for next time.",
    value: lastEmail,
    validateInput: (v) => (EMAIL_RE.test(v.trim()) ? null : "Enter a valid email address"),
    ignoreFocusOut: true,
  });
  if (contactEmail === undefined) return;

  await context.globalState.update("ssg.feedbackEmail", contactEmail.trim());

  const input: FeedbackInput = {
    category,
    severity,
    subject: subject.trim(),
    description: description.trim(),
    contactEmail: contactEmail.trim(),
  };

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "SigmaShake SSG — Submitting ticket…",
      cancellable: false,
    },
    async () => {
      try {
        const result = await submit(context, input);
        if (result.ticket_id) {
          const view = "View ticket";
          const close = "Dismiss";
          const choice = await vscode.window.showInformationMessage(
            `Ticket ${result.ticket_id} created. Our team will be in touch at ${input.contactEmail}.`,
            view,
            close,
          );
          if (choice === view) {
            await vscode.env.openExternal(
              vscode.Uri.parse(`https://accounts.sigmashake.com/support/tickets/${result.ticket_id}`),
            );
          }
        } else {
          void vscode.window.showInformationMessage(result.message ?? "Feedback submitted.");
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const open = "Open Support Portal";
        const choice = await vscode.window.showErrorMessage(
          `Could not submit feedback: ${message}`,
          open,
        );
        if (choice === open) {
          await vscode.env.openExternal(vscode.Uri.parse("https://sigmashake.com/support"));
        }
      }
    },
  );
}

interface FeedbackResponse {
  ok?: boolean;
  ticket_id?: string;
  message?: string;
  error?: string;
}

async function submit(
  context: vscode.ExtensionContext,
  input: FeedbackInput,
): Promise<FeedbackResponse> {
  const { host, port } = getConfig();
  const token = await getToken(context);

  const boundary = `----SsgFeedback${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const parts: Buffer[] = [];

  const append = (name: string, value: string): void => {
    parts.push(
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
          `${value}\r\n`,
        "utf8",
      ),
    );
  };

  append("subject", input.subject);
  append("category", input.category);
  append("severity", input.severity);
  append("description", input.description);
  append("contact_email", input.contactEmail);
  append("route", "vscode-extension");
  parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));

  const body = Buffer.concat(parts);

  return new Promise<FeedbackResponse>((resolve, reject) => {
    const req = http.request(
      {
        hostname: host,
        port,
        path: "/api/support/feedback",
        method: "POST",
        headers: {
          "X-SigmaShake-Token": token,
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": body.length,
          "X-SigmaShake-Channel": "vscode",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed: FeedbackResponse;
          try {
            parsed = JSON.parse(raw) as FeedbackResponse;
          } catch {
            reject(new Error(`Daemon returned non-JSON (${res.statusCode}): ${raw.slice(0, 200)}`));
            return;
          }
          if ((res.statusCode ?? 0) >= 400) {
            const msg =
              parsed.error ??
              (res.statusCode === 401
                ? "Sign in first: run `ssg auth login` in a terminal, then retry."
                : `Daemon responded ${res.statusCode}`);
            reject(new Error(msg));
            return;
          }
          resolve(parsed);
        });
      },
    );
    req.on("error", (err) => {
      reject(
        new Error(
          `Cannot reach SSG daemon at ${host}:${port}. Is \`ssg serve\` running? (${err.message})`,
        ),
      );
    });
    req.setTimeout(20_000, () => {
      req.destroy(new Error("Request timed out after 20s"));
    });
    req.write(body);
    req.end();
  });
}
