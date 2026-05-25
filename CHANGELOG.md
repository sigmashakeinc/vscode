# Changelog

## [0.1.15] — 2026-05-16

### Fixed
- **Session tree counters clamp to ≥0.** `SessionItem` rendered `evals`,
  `allowed`, `blocked`, `asked` directly from the API. The daemon's
  `/api/json/sessions/list` returns SQL `COUNT(*)` (always non-negative),
  but a sign flip anywhere upstream — a stale daemon build, a BigInt
  coercion misfire, or an in-flight type race — would otherwise propagate
  to the sidebar tree and the hover tooltip as "−1234 evals". Clamping
  at the boundary closes the entire class.

## [0.1.14] — 2026-05-16

### Fixed
- **Activation no longer blocks on the daemon probe.** `activate()` used to
  `await connect()`, which waits up to 8s on the HTTP socket. On any box
  where the daemon is down VS Code surfaced "this extension is slow to
  load" toasts. The initial connect is now fire-and-forget; the status bar
  carries the connecting → online/offline/unauthorized state and the
  existing offline/unauthorized notifications drive recovery.
- **SSE reconnect timer no longer doubles per cycle.** `res.on('end')` and
  `req.on('error')` both fire when the daemon drops a socket, so the
  reconnect path was called twice per disconnect — and because the timer
  handle was overwritten without clearing the previous one, both fired.
  Each daemon restart doubled the SSE connection count. The reconnect is
  now idempotent per connection (cleared by `settled` flag, also clears
  the previous timer handle defensively).
- **SSE parser accumulates multi-line `data:` payloads correctly.** The
  previous parser fired `onEvent` per `data:` line, which split any
  multi-line payload into N partial events and dropped the `event:`
  pairing on all but the first. Now matches the SSE spec — accumulate
  until blank line, then flush as one event.
- **Provider refreshes don't pile up on a slow daemon.** Audit, Pending,
  Workspace, and Sessions providers now carry the same `loading` in-flight
  guard that Rules already had. Without it, when the daemon stalled the
  5s poll timer kept stacking 8s requests indefinitely and the last-to-
  return won.
- **`findSsgBinary()` is async with a 60s memo.** Was `execFileSync`,
  called synchronously from `notifyOffline()` — froze the renderer thread
  briefly on every offline toast. Now async + cached.
- **Dashboard panel skips no-op rebuilds on tab-switch.** `onDidChangeViewState`
  rebuilt the HTML + reloaded the iframe on every reveal, costing a token
  read and daemon round-trip every Cmd-1/2/3 between editors. The HTML is
  only rebuilt now when the token actually changed.
- **UTF-8 boundaries preserved in API responses.** `ssgClient.request()`
  now calls `res.setEncoding('utf8')` so multi-byte sequences split across
  network chunks decode cleanly. Without this, rule messages or tool
  inputs containing non-ASCII characters could mojibake at chunk boundaries.
- **`test/live-daemon.test.ts` skips cleanly with no daemon.** `beforeAll`
  used `client.isAlive()` (8s HTTP timeout) which routinely blew past
  Bun's 5s hook budget on machines without a daemon — failing instead of
  skipping. Now uses a 1s TCP probe.

### Changed
- `vscode:prepublish` and `publish:all` scripts switched from `pnpm` to
  `npm` to match the project's stated tooling (see `CLAUDE.md`).

### Notes
- 135 tests passing (134 before plus 1 new test for `findSsgBinary` cache).

## [0.1.11] — 2026-05-15

### Added
- **`SSG: Start Daemon`** command — spawns `ssg serve` detached on
  localhost so the user no longer has to switch to a terminal to start
  the daemon. The offline notification and the dashboard panel's
  unreachable screen now offer this as a one-click action when `ssg`
  is on PATH.
- Offline notification distinguishes "daemon down on localhost (we can
  fix this for you)" from "remote daemon unreachable (we cannot)". Each
  case gets actionable buttons appropriate to the situation.

### Fixed
- **Misclassification of "daemon down" as an auth problem.** Most users
  hitting an empty sidebar were running into a missing `ssg serve`, not
  a stale token. The new offline path leads them to the right fix in
  one click instead of sending them down the auth-troubleshooting rabbit
  hole.

### Notes
- 117 tests passing (6 new in `test/daemon.test.ts`) covering the port
  probe timing, late-binding port detection, and the remote-host guard
  that refuses to spawn a daemon on a machine the extension can't reach.

## [0.1.10] — 2026-05-15

### Fixed
- **Authentication just works on localhost.** Previously, once any token
  value was stored in VS Code's secret store (intentionally or by an early
  install flow), it shadowed `~/.sigmashake/dashboard.token` forever. If
  that stored token went stale — daemon reinstall, token rotation, or just
  a bad initial paste — every API call returned 401 and the user had no
  visible path to recovery. The extension now treats the token file as
  authoritative on `127.0.0.1` / `localhost` / `::1`; the stored secret is
  only consulted for remote daemons or as a fallback when the file is
  unreadable. Daemon-side rotations are picked up automatically because
  the token is resolved per-request via a thunk rather than cached at
  client construction.

### Added
- **`SSG: Clear Stored Token (use local daemon)`** command — wipes the
  VS Code secret store entry in one click. After running, the extension
  falls back to `~/.sigmashake/dashboard.token`.
- **`SSG: Show Auth Diagnostics`** command — prints daemon URL, host
  classification (local vs. remote), token file path, effective token
  source, and live probe state to the new "SigmaShake SSG" Output channel.
  First thing to run when the sidebar appears empty.
- **Status bar distinguishes auth from network.** When the daemon responds
  with 401/403, the status bar shows `$(shield) SSG $(key)` on an error
  background and clicks through to the diagnostics command. Plain offline
  (daemon unreachable) keeps the existing warning-background icon.
- **Embedded dashboard panel shows an auth-specific offline screen** with
  "Set Auth Token…" and "Use Local Daemon Token" buttons that route to the
  new commands.
- **One-time auth notification** with the same one-click recovery actions
  shows up when the extension first detects a 401 (does not repeat).
- **`SSG: Set Auth Token…`** is now a quick-pick rather than a free-text
  input. Three explicit choices — "Use the local daemon token" (clears the
  secret), "Paste a token" (for remote daemons), and "Clear stored token".
  Eliminates the previous trap where pre-filled inputs would silently
  re-store the same stale value.

### Notes
- 10 new tests pin the file-vs-secret priority logic against a sandboxed
  `$HOME`, including legacy plain-text token files and the `::1` / LAN
  host edge cases. Full suite is 69 passing.

## [0.1.7] — 2026-05-15

### Added
- **Workspace sidebar** — new tree view under the SSG activity bar icon
  listing all monorepo projects from `/api/json/workspace/projects`
  (same data the SigmaShake Desktop Workspace UI renders). Each project
  shows its type chip (Bun, Cloudflare Worker, Elixir, native), and
  expanding a project lists its `package.json` scripts.
- **Inline actions** on workspace items:
  - **Open folder** on a project — launches the project in a new VS Code window
  - **Run script** on a script — loads `bun run <name>` (or the raw command
    for non-Bun projects) into a per-project terminal. The text is preloaded
    without pressing Enter so a typo can't auto-execute.
- **`SSG: Open Workspace`** command + sidebar header button — opens the full
  SigmaShake Workspace UI (same React SPA as the Desktop app) inside a
  VS Code WebView panel.
- **`SSG: Open Rules Panel`**, **`SSG: Open Audit Panel`**, **`SSG: Open
  Approvals Panel`** — open the matching dashboard route inside VS Code
  instead of having to jump out to the browser. The "Open" button on each
  sidebar's title now routes to the dashboard panel for that view, so the
  rich charts + filters are one click away from the tree.

### Notes
- The Workspace tree refreshes on a 4×-slower cadence than the other
  sidebars (every 20s vs 5s by default) — project metadata changes rarely
  and we'd rather keep the workspace endpoint quiet.

## [0.1.6] — 2026-05-15

### Fixed
- **Pending Approvals no longer throws `approval.input.slice is not a function`**.
  The daemon's `/api/json/pending` emits `toolCall.input` as a raw object
  (`{command: "echo confirm-me"}`), while `/api/state/activity` emits it as
  a JSON-encoded string. Providers called `.slice()` on the field for the
  description and tooltip, crashing the entire Pending sidebar on any
  object-shaped input. The client now coerces both audit and pending
  inputs to a stable string representation via `stringifyInput()`, and
  the providers also defensively wrap with `String()` to belt-and-suspender
  any future drift.

### Known limitations (daemon-side, not the extension)
- The Rules sidebar shows what `/api/json/rules` returns (the same data
  the SSG dashboard renders). On daemons where `health.rules` reports a
  larger number than the sidebar displays, the difference is an in-engine
  counter that includes scopes not exposed through the public rules API.
  Same behavior in the dashboard SPA.

## [0.1.5] — 2026-05-15

### Fixed
- **Status bar eval total is now accurate**. v0.1.4 used the daemon's
  `start` counter as the total, but `start` actually counts daemon-start
  events since `since_ms` — it was `1` on a daemon that had handled 817
  real evals (815 allowed + 2 blocked). The status bar now sums the
  per-decision counters (`block + allow + ask + log + shadow + force`).
  Live verification: 8/8 method calls now return correctly shaped data
  against the running daemon, with real non-zero totals.

## [0.1.4] — 2026-05-15

### Fixed
- **Status bar now shows real eval and blocked counts**. v0.1.3 read
  `{total, blocked, allowed}` from `/api/state/counters`, but the daemon
  actually emits per-decision counters `{block, allow, ask, log, shadow,
  force, start, pending}`. The status bar therefore showed `SSG | 0 evals`
  forever even on a busy daemon. `getStats()` now accepts both shapes; when
  `start` is absent it falls back to summing the decision-type counters.
- **Audit Log entries no longer claim to be "482810h ago"**. The daemon
  emits `timestamp` in seconds (UNIX epoch ~1.7e9), but the previous
  `formatRelativeTime()` differenced it against `Date.now()` in
  milliseconds. Now auto-detects seconds vs ms by magnitude and adds a
  proper days bucket for older entries.
- **`WorkspaceProject` shape matches the daemon**. Daemon emits
  `{slug, dir, type, description, scripts}`; the extension's type still
  exposes `{name, path, ...}`, with the client normalizing on read.
  Unknown `type` values coerce to `"unknown"` so the TS union stays sound.

### Added
- 12 more tests (52 total). New tests pin every shape adapter against
  both the native and the daemon-emitted payload, and a regression test
  covers the relative-time bug across seconds/ms/zero/NaN inputs.

## [0.1.3] — 2026-05-15

### Fixed
- **Sidebars no longer crash with `this.entries.map is not a function`** on refresh.
  The previous client mistakenly unwrapped `res.entries` from the daemon's
  `/api/state/activity` response — but that endpoint returns a bare array, and
  `Array.prototype.entries` is a method (a *function*, not undefined), so the
  fallback never fired and the provider stored the method instead of the data.
  The client now matches the daemon contract exactly: bare arrays for audit +
  pending, `{files, rulesets}` envelope for rules, with `Array.isArray()` guards
  on every list-returning call so future drift fails empty instead of crashed.
- **Activity bar icon now renders the Σ glyph** instead of a blank circle.
  VS Code masks activity-bar icons with `currentColor`, so the previous SVG's
  radial gradient and filter rendered as invisible. New icon is a monochrome,
  single-color glyph that picks up the theme's accent color when active.
- `getHealth()` now adapts the daemon's `{healthy, rules, pending}` payload to
  the extension's `DaemonHealth` interface — the status bar previously rendered
  `undefined` counts on healthy daemons.
- `PendingApproval` items now correctly read `toolCall.tool` / `toolCall.input`
  / `ruleMessage` from the daemon's camelCase payload (previous build silently
  rendered every pending approval as an empty row).

### Added
- 40-test smoke + integration suite (`bun test`) covering every shape the
  daemon API can emit — bare arrays, legacy envelopes, garbage payloads,
  HTTP errors. Includes a `live-daemon.test.ts` that hits a running
  `ssg serve` and walks every endpoint the extension calls.
- `asArray()` defense-in-depth helper exported from `ssgClient.ts` so future
  providers can wrap any hand-stored list with the same guard.

## [0.1.2] — 2026-05-15

### Added
- `SSG: Report a Bug…` command — multi-step form (category, severity, subject, description, email) that files a ticket directly with SigmaShake support via the local daemon's `/api/support/feedback` proxy. A diagnostic bundle is attached automatically.
- `SSG: Send Feedback…` command — same flow with a free-form category picker (bug / feature request / question / incident).
- `SSG: Open Documentation` command — opens docs.sigmashake.com in your default browser.
- `SSG: Open Support Portal` command — opens support.sigmashake.com in your default browser.
- Dashboard panel toolbar — quick-access "Report a bug" and "Docs" buttons next to the existing "Open in browser" and "Reload" actions.

### Changed
- **Marketplace categories** now align with the AI-governance use case: `AI`, `Linters`, `Programming Languages`, `Snippets`, `Machine Learning` (previously `Other`, `Linters`, `Snippets`). New keywords cover `claude-code`, `mcp`, `pretooluse`, `soc2`, and `iso27001`.
- Dashboard host/port now respect `ssg.daemonHost` everywhere (previously the embedded panel hardcoded `127.0.0.1`).
- Tightened CSP on the embedded dashboard panel: `connect-src` and `img-src` now scope to the daemon origin only.
- Auth token interpolation in the panel's inline script is now properly escaped — defends against token paste containing quotes or newlines.
- Extension now declares `extensionKind: ["ui", "workspace"]` so it works in remote/SSH/Codespaces sessions (the daemon must be reachable from whichever environment hosts the extension).

### Fixed
- `ssg.autoStart` no longer warns twice when the daemon is unreachable.

## [0.1.1] — 2026-05-14

### Fixed
- Repackaged with updated brand assets (`media/sigmashake.png`, `media/sigmashake.svg`).

## [0.1.0] — 2026-05-14

### Added
- Pending Approvals sidebar — approve or deny AI tool calls without leaving VS Code
- Rules sidebar — browse, toggle, and manage `.rules` files
- Audit Log sidebar — live view of the last 50 AI tool evaluations
- Embedded Dashboard panel — full SSG React SPA in a VS Code WebView
- Status bar item — daemon health, pending count, and eval totals
- SSE live updates — real-time refresh from `/api/events` stream
- `.rules` language support — syntax highlighting, folding, snippets
- Commands: `SSG: Open Dashboard`, `SSG: Set Auth Token`, `SSG: Show Daemon Status`, `SSG: New Rule…`
- Configuration: `ssg.daemonPort`, `ssg.daemonHost`, `ssg.pollInterval`, `ssg.autoStart`
- Always Allow / Always Deny — save autopilot rules directly from pending approvals
