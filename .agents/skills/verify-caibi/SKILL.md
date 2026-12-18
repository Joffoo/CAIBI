---
name: verify-caibi
description: Verify 传彩笔 CAIBI (visual-reverse-compiler) Chrome MV3 extension behavior in real Chrome via Shadow DOM HUD triggers, 0-token physics, BYOK settings, SSE vision compilation, image generation, and IndexedDB history. Use when proving UI/extension changes, reproducing bugs, or validating persistence after edits.
---

# Verify 传彩笔 CAIBI

Drive the real **传彩笔 CAIBI** (`visual-reverse-compiler`) Chrome Manifest V3 extension in a real, headed Chrome window with an isolated disposable profile and local fixture/BYOK-boundary server.

- **Primary surface:** Chrome MV3 content-script Shadow DOM HUD (`<vrc-hud>`) injected onto web pages (`<all_urls>`), paired with the MV3 Background Service Worker (`background.js`), `chrome.storage.local` (`vrc_settings`), and extension-origin IndexedDB (`vrc-history` with `records` and `assets`).
- **Companion suites:** `npm run typecheck` (`tsc --noEmit`), `npm run test:e2e` (monolithic 20+ check regression suite in `test/e2e.mjs` on fixed port `18742`), and `.agents/skills/vrc-prompt-eval/SKILL.md` (5-image live-LLM prompt reconstruction benchmark).
- **Feature map:** Read [`features/README.md`](features/README.md) before driving a feature. It indexes the maintained user-facing journeys and proof rules.

## Launch

Build the unpacked MV3 bundle first whenever `src/` changed, then start an isolated verification run with a unique `--run-id`.

- **Recommended in agent runners (background daemon, survives Windows Job Objects):** Start `serve` as a background daemon (`IsDaemon: true` / dedicated terminal):

```bash
npm run build
node .agents/skills/verify-caibi/scripts/control-caibi.mjs serve --run-id <run-id>
```

- **Interactive terminal / single-script shell:** `launch --run-id <run-id>` spawns `serve` detached and returns once ready. Do not use detached `launch` across separate Windows agent shell calls, because the command runner terminates detached children when a short-lived shell exits.

- **Isolation:** Each `--run-id` gets an OS-assigned loopback port (`127.0.0.1:0`), a fresh Chrome profile under `<os.tmpdir()>/verify-caibi/runs/<run-id>/profile`, and its own `state.json`. Two runs with distinct `--run-id` values run side by side without port or profile collisions. Reusing an already active `--run-id` fails fast instead of double-driving a live session.
- **Usable readiness:** `serve` prints `READY <json>` (and writes `state.json`) only after `.output/chrome-mv3/` passes build fingerprinting, the local fixture/mock server listens, Chrome loads the unpacked extension via CDP `enableExtensions`, the MV3 Service Worker target is active, the target page (`${serverUrl}/`) finishes loading `#target` (`test/fixtures/test-image.jpg`, 800×600), and `<vrc-hud>` mounts its Shadow DOM root.
- **Output:** JSON containing `serverUrl`, `extensionId`, `build.hash`, `daemonPid`, `chromePid`, and `evidenceDir` (`.scratch/verify-caibi/evidence/<run-id>`).

## Doctor

Run this strictly read-only check before driving a feature or whenever anything looks off:

```bash
node .agents/skills/verify-caibi/scripts/control-caibi.mjs doctor --run-id <run-id>
```

`doctor` exits `0` only when all seven checks pass:

1. `daemonAlive` — recorded `daemonPid` is running.
2. `serverOwned` — `${serverUrl}/__control/health` matches this `runId` and `daemonPid`.
3. `buildCurrent` — `.output/chrome-mv3/{manifest.json,background.js,content-scripts/content.{js,css}}` SHA-256 fingerprint matches the loaded build (catches stale builds after edits).
4. `browserConnected` — daemon holds a live Puppeteer browser session.
5. `serviceWorkerActive` — extension Service Worker for `extensionId` responds to a read-only check.
6. `targetImageLoaded` — `#target` on the target page has `naturalWidth > 0`.
7. `shadowHudMounted` — `<vrc-hud>` Shadow DOM root is mounted.

It also prints redacted `vrc_settings` (`hasApiKey` / `hasImageGenApiKey`, never raw secrets), extension-origin IndexedDB record/asset counts, and local mock endpoint counters.

## Drive

Every command connects over CDP, interacts inside `<vrc-hud>` Shadow DOM (or the real target page for triggers), and disconnects without closing Chrome:

```bash
# Trigger HUD on #target (real mouse/keyboard events)
node .agents/skills/verify-caibi/scripts/control-caibi.mjs trigger --run-id <run-id> --mode alt-rightclick
node .agents/skills/verify-caibi/scripts/control-caibi.mjs trigger --run-id <run-id> --mode alt-q
node .agents/skills/verify-caibi/scripts/control-caibi.mjs trigger --run-id <run-id> --mode badge

# Wait for visible text inside <vrc-hud> Shadow DOM
node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "HARD FACTS"

# Click by button text, title, or aria-label (use --last for topmost overlay buttons like drawer close)
node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "设置"
node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "生成图片" --index 1
node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --card-title "点击设为垫图"

# Fill React controlled inputs / textareas / selects / file uploads
node .agents/skills/verify-caibi/scripts/control-caibi.mjs fill --run-id <run-id> --placeholder "api.openai.com" --value "<serverUrl>/v1"
node .agents/skills/verify-caibi/scripts/control-caibi.mjs select --run-id <run-id> --value "qwen-vl-max"
node .agents/skills/verify-caibi/scripts/control-caibi.mjs upload --run-id <run-id> --file "test/fixtures/test-image.jpg" --index 0
node .agents/skills/verify-caibi/scripts/control-caibi.mjs press --run-id <run-id> --key "Escape"

# Reload page to prove persistence across navigation
node .agents/skills/verify-caibi/scripts/control-caibi.mjs reload --run-id <run-id>
```

Prefer stable handles (`--text`, `--card-title`, `--placeholder`, `--value`, `--key`) over DOM coordinates. Follow the exact feature recipes in [`features/README.md`](features/README.md).

## Evidence

Store all proof artifacts under `.scratch/verify-caibi/evidence/<run-id>/<feature-id>/`:

```bash
# Structured Shadow DOM snapshot (buttons, inputs with redacted passwords, full visible text)
node .agents/skills/verify-caibi/scripts/control-caibi.mjs snapshot --run-id <run-id> \
  --out ".scratch/verify-caibi/evidence/<run-id>/<feature-id>/01-state.json"

# Real Chrome viewport screenshot showing target page + HUD identity
node .agents/skills/verify-caibi/scripts/control-caibi.mjs screenshot --run-id <run-id> \
  --out ".scratch/verify-caibi/evidence/<run-id>/<feature-id>/01-screen.png"

# Read-only side-effect audit (redacted chrome.storage.local, IndexedDB vrc-history, mock HTTP counts)
node .agents/skills/verify-caibi/scripts/control-caibi.mjs inspect-state --run-id <run-id> \
  --out ".scratch/verify-caibi/evidence/<run-id>/<feature-id>/02-side-effects.json"
```

**Proof standards:**

- **Real user path:** Drive triggers, buttons, inputs, and reloads through the UI—never write `chrome.storage.local` or IndexedDB directly to simulate a user save.
- **Action + state:** Capture both the triggered state (or pre-action state) and the resulting state, not only a final screen.
- **Side effects verified:** Pair visual snapshots/screenshots with `inspect-state` (confirming `vrc_settings`, `vrc-history` records/assets, and exact mock HTTP call counts) and `reload` for persistence claims.
- **Honest mock boundary:** Only the external BYOK OpenAI-compatible HTTP API is mocked on the local loopback server (`/v1/models`, `/v1/chat/completions`, `/two-stage/v1/chat/completions`, `/slow/v1/chat/completions`, `/v1/images/edits`, `/v1/images/generations`, `/openrouter/v1/chat/completions`, `/gen-only/v1/images/generations`). Chrome, MV3 extension loading, Service Worker CORS image fetch, Canvas 0-token physics, `chrome.runtime.Port` SSE streaming, `chrome.storage.local`, and IndexedDB are all real.
- **Native Chrome UI stand-in:** Chrome's browser-chrome toolbar button (`chrome.action.onClicked`) and OS-native right-click context menu (`chrome.contextMenus.onClicked`) are outside web DOM. `--mode open-workbench` sends the exact `{ type: 'OPEN_HUD' }` message to the active tab and records `"standIn": "runtime-message-for-chrome-toolbar-action"`; always disclose that stand-in when reporting toolbar-icon coverage.

## Cleanup

Always tear down every run—including failed runs—so no Chrome windows or loopback ports are stranded:

```bash
node .agents/skills/verify-caibi/scripts/control-caibi.mjs teardown --run-id <run-id>
```

- Sends `POST /__control/shutdown` to this run's local daemon, waits for graceful browser + server exit, and only falls back to terminating the exact recorded `daemonPid` / `chromePid` (never kills by process name).
- Deletes `<os.tmpdir()>/verify-caibi/runs/<run-id>/` (disposable Chrome profile, `state.json`, daemon log).
- **Never deletes `.scratch/verify-caibi/evidence/<run-id>/`.** Confirm evidence files remain readable after teardown.

## Helpers

| Script | Invocation | Purpose |
| --- | --- | --- |
| [`scripts/control-caibi.mjs`](scripts/control-caibi.mjs) | `node .agents/skills/verify-caibi/scripts/control-caibi.mjs <cmd> --run-id <id> [flags]` | Isolated Chrome MV3 + local BYOK mock harness. Run without args for full command summary. |

Subcommands: `serve`, `launch`, `doctor`, `trigger`, `click`, `fill`, `select`, `upload`, `press`, `wait`, `reload`, `snapshot`, `screenshot`, `inspect-state`, `reset-state`, `teardown`.
