# Vision reverse-compile & prompt workspace

Vision reverse-compile runs a user-initiated streaming Vision LLM request over the background Service Worker, renders structured JSON and lossless Short Prompt blocks with deterministic aspect ratios, lets the user edit ratios/fields or cancel mid-stream, exports Obsidian Markdown, and saves the compiled record to IndexedDB.

## Sub-features

- `compile-missing-key-guard` shows a friendly API Key error without calling the API when no key is set.
- `compile-cancel` cancels an in-flight streaming request and preserves the 0-token `HARD FACTS` confirm card.
- `compile-sse-dual-output` streams reasoning/content chunks and renders `① JSON PROMPT` and `② SHORT PROMPT` with deterministic `aspect_ratio` and `画幅比例`.
- `workspace-ratio-and-edit` switches preset/custom aspect ratios in sync across both prompt blocks and supports inline JSON/Short Prompt editing.
- `workspace-export-and-persist` copies/downloads Obsidian Markdown and persists the compiled record in extension-origin IndexedDB (`vrc-history`).

## How to get to it (user POV)

- Trigger the HUD on an image to reach the confirm card, then click `开始 Vision LLM 解构（JSON + 精简版提示词）`.
- Click `↻ 重试编译` on a compile error card.

## Driving it with control-caibi

Preconditions:

- Isolated run `<run-id>` is healthy (`doctor --run-id <run-id>` returns `"healthy": true`) with known `<serverUrl>`.
- Start from clean baseline state (`reset-state`) so the missing-key guard can be verified before configuring settings.

- **Verify missing-key guard**. Trigger HUD and click `开始 Vision LLM 解构` before setting an API key. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs trigger --run-id <run-id> --mode alt-rightclick`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "开始 Vision LLM 解构"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "开始 Vision LLM 解构"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "API Key"`. The HUD shows `LLM 编译失败（物理事实已保留）` with the `API Key` message while `HARD FACTS` remains visible.
- **Verify mid-stream cancellation**. Open Settings, point `BASE URL` to `<serverUrl>/slow/v1` with API key `sk-verify-local` and model `qwen-vl-max`, save, return to confirm, start compile, and click `取消生成`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "检查 BYOK 设置"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs fill --run-id <run-id> --placeholder "api.openai.com" --value "<serverUrl>/slow/v1"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs fill --run-id <run-id> --placeholder "sk-…" --value "sk-verify-local"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs fill --run-id <run-id> --placeholder "gpt-4o" --value "qwen-vl-max"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "SAVE SETTINGS"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "重试编译"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "取消生成"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "取消生成"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "开始 Vision LLM 解构"`. The toast `已取消生成，物理事实已保留` appears and the HUD returns to confirm state without saving an incomplete record.
- **Run full SSE compile**. Point `BASE URL` to `<serverUrl>/v1`, save, and click `开始 Vision LLM 解构`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "设置"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs fill --run-id <run-id> --placeholder "api.openai.com" --value "<serverUrl>/v1"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "SAVE SETTINGS"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "开始 Vision LLM 解构"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "SHORT PROMPT"`. The workspace renders `瑞士平面海报 · Verify`, `① JSON PROMPT`, `aspect_ratio` = `4:3`, `② SHORT PROMPT`, and `画幅比例 4:3`.
- **Switch aspect ratio and inline-edit JSON**. Click preset `16:9` and toggle JSON `编辑`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "16:9" --exact`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "画幅比例 16:9"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "编辑" --exact`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "完成"`. Both `aspect_ratio` and `SHORT PROMPT` update to `16:9`, and JSON values become editable textareas. Click `完成` to exit edit mode.
- **Capture workspace and IndexedDB persistence proof**. Capture snapshot, screenshot, and `inspect-state`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs snapshot --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/vision-compile-workspace/01-workspace.json"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs screenshot --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/vision-compile-workspace/01-workspace.png"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs inspect-state --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/vision-compile-workspace/02-idb-state.json"`. `idb.recordCount` is `1` with `category: "瑞士平面海报 · Verify"` and `mockStats.visionSse === 1`.

## Gotchas

- Use `<serverUrl>/two-stage/v1` instead of `<serverUrl>/v1` when specifically testing the 2-agent diverge→converge round-trip (where the first response omits `short_prompt`).
- Aspect-ratio edits and inline JSON/Short Prompt edits live in workspace component state for copying, Markdown export, and image generation; they do not overwrite the original saved IndexedDB record.
- Clicking `复制 .MD` uses the browser clipboard API, which may fall back to `execCommand('copy')` in non-focused windows; assert the toast `✓ 已复制 Obsidian Markdown` rather than inspecting OS clipboard contents.
