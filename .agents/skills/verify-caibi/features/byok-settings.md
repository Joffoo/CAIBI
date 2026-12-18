# BYOK settings & model discovery

BYOK settings let a user configure an OpenAI-compatible Vision API endpoint, fetch models from `/models`, optionally configure an Image Gen model, choose a trigger mode, guard against losing unsaved edits, and persist settings to `chrome.storage.local`.

## Sub-features

- `settings-open` opens `BYOK SETTINGS` from the HUD header, idle workbench, confirm card, or error card.
- `settings-fetch-models` calls `/models` on the configured Base URL and populates the selectable model dropdown.
- `settings-image-gen-toggle` expands `IMAGE GEN · 生图模型配置（可选）` and configures an optional image generation model.
- `settings-discard-guard` prompts `有未保存的设置修改，确定放弃并关闭吗？` when closing dirty edits.
- `settings-save-persist` saves `vrc_settings` to `chrome.storage.local` and retains values across page reloads.

## How to get to it (user POV)

- Click `设置` in the HUD header bar.
- Click `配置 BYOK 设置` in the idle workbench.
- Click `切换模型` on the confirm card or `检查 BYOK 设置` on an error card.

## Driving it with control-caibi

Preconditions:

- Isolated run `<run-id>` is healthy (`doctor --run-id <run-id>` returns `"healthy": true`) with clean baseline state and known `<serverUrl>`.

- **Open HUD and Settings**. Trigger the HUD and click `设置`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs trigger --run-id <run-id> --mode alt-rightclick`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "HARD FACTS"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "设置"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "BYOK SETTINGS"`. The `BYOK SETTINGS` modal appears.
- **Verify dirty-close guard**. Edit `BASE URL` without saving and click the modal close button (`✕` at `--last`). Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs fill --run-id <run-id> --placeholder "api.openai.com" --value "<serverUrl>/v1"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "✕" --last`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "有未保存的设置修改"`. The discard confirmation banner appears; click `继续编辑` via `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "继续编辑"`.
- **Fetch models and select Vision model**. Enter an API key, click `拉取模型`, and select `qwen-vl-max`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs fill --run-id <run-id> --placeholder "sk-…" --value "sk-verify-local"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "拉取模型" --index 0`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "已拉取 2 个模型"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs select --run-id <run-id> --value "qwen-vl-max"`. The Vision model field updates to `qwen-vl-max`.
- **Configure optional Image Gen and Trigger Mode**. Expand `IMAGE GEN`, enter a model, choose `两者同时启用`, and save. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "IMAGE GEN"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs fill --run-id <run-id> --placeholder "dall-e-3" --value "gpt-image-mock"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "两者同时启用"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs screenshot --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/byok-settings/01-filled-modal.png"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "SAVE SETTINGS"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "BYOK SETTINGS" --absent`. The modal closes and the confirm card shows `OpenAI · qwen-vl-max` and `OpenAI · gpt-image-mock`.
- **Confirm persistence across reload**. Reload the page, re-open the HUD, and inspect storage + UI. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs reload --run-id <run-id>`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs trigger --run-id <run-id> --mode alt-q`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "qwen-vl-max"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs snapshot --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/byok-settings/02-after-reload.json"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs inspect-state --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/byok-settings/03-storage-state.json"`. Both the reopened HUD and `settings` in `inspect-state` show `model: "qwen-vl-max"`, `imageGenModel: "gpt-image-mock"`, `triggerMode: "both"`, `hasApiKey: true`, and `mockStats.models >= 1`.

## Gotchas

- Clicking `✕` without `--last` hits the HUD header close button instead of the modal's close button.
- `snapshot` and `inspect-state` always redact password/API key values; verify presence via `hasApiKey: true` rather than raw key text.
- Pressing `Escape` while `SettingsModal` is open closes the modal immediately without triggering the dirty-close banner (the banner triggers on clicking the modal `✕` button).
- Leaving `MODEL · 视觉模型名` empty is valid to save, and must produce an explicit `未配置视觉模型` error if the user later clicks `开始 Vision LLM 解构`.
