# 传彩笔 CAIBI verification map

This directory is the maintained source for verifying the user-facing behavior of **传彩笔 CAIBI** (`visual-reverse-compiler`). Read this index before driving the extension, then follow the matching feature file.

## Baseline preconditions

- Build the unpacked MV3 bundle with `npm run build` so `.output/chrome-mv3/` reflects the current working tree.
- Launch an isolated run via `node .agents/skills/verify-caibi/scripts/control-caibi.mjs serve --run-id <run-id>` (as a background daemon, or `launch --run-id <run-id>` in an interactive shell) and note its returned `serverUrl` (`http://127.0.0.1:<port>`).
- Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs doctor --run-id <run-id>` and require `"healthy": true` (`buildCurrent`, `serverOwned`, `serviceWorkerActive`, `targetImageLoaded`, and `shadowHudMounted` all `true`).
- Confirm the fixture page serves `test/fixtures/test-image.jpg` (800×600, aspect ratio `4:3`) at `#target`.
- Never drive a Chrome instance or profile not launched by this verification run.

## Driving conventions

- Start each feature recipe from a clean baseline (`reset-state --run-id <run-id>` or a fresh `--run-id`) unless its `Preconditions:` specify configured settings or seeded records.
- Use stable handles (`--text`, `--card-title`, `--placeholder`, `--value`, `--key`) via `node .agents/skills/verify-caibi/scripts/control-caibi.mjs`.
- Treat `<run-id>` and `<serverUrl>` as placeholders filled from `launch` output; keep all button labels, titles, and placeholders literal.
- Wait for visible Shadow DOM state (`wait --text ...` / `--absent`) rather than fixed sleeps.
- Reset mutated state between journeys inside one run, and always finish with `teardown --run-id <run-id>`. Never delete `.scratch/verify-caibi/evidence/<run-id>/` during cleanup.

## Proof and skip reporting

- Capture both the user action state and the resulting state, not only a final screen.
- UI proof pairs a Shadow DOM JSON snapshot (`snapshot --out ...`) and a viewport screenshot (`screenshot --out ...`) showing `传彩笔 CAIBI` HUD identity and target context.
- Persistence and side-effect proof includes `inspect-state --out ...` (redacted `vrc_settings`, extension-origin IndexedDB `vrc-history`, and local mock HTTP request counters) plus a `reload` followed by a second user-facing view.
- Record the feature ID, `--run-id`, and entry point used alongside every artifact path.
- Report any unreachable entry point with the attempted command and the unmet precondition; never report a skipped entry point as verified through another path.
- Disclose explicitly whenever `--mode open-workbench` is used as a stand-in for clicking Chrome's native toolbar action button.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, followed by exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with control-caibi` starts with `Preconditions:` and uses labeled bullets pairing each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Trigger & 0-token physics](./trigger-and-physics.md) covers `Alt + Right-Click`, `Alt + Q`, floating `[+]` badge, workbench file/URL entry, `HARD FACTS` extraction, and the manual LLM confirmation gate.
- [BYOK settings & model discovery](./byok-settings.md) covers OpenAI-compatible Base URL/API Key setup, `/models` discovery, optional Image Gen config, trigger modes, unsaved-discard guard, and persistence.
- [Vision reverse-compile & prompt workspace](./vision-compile-workspace.md) covers manual SSE compilation, missing-key/model guards, live cancel, dual JSON + Short Prompt outputs, ratio switching, inline editing, and Obsidian Markdown export.
- [Image generation & character assets](./image-gen-and-assets.md) covers `50/50` and `漫转真人` character extraction, unified reference-image selection, JSON/Short prompt image generation, local upload, starring, renaming, and two-step delete.
- [Global IndexedDB history drawer](./history-drawer.md) covers cross-reload history browsing across `解剖记录`, `生成图片`, and `人物资产`, keyword + 12-color-family filtering, workspace restoration, and two-step delete / `CLEAR` guards.
