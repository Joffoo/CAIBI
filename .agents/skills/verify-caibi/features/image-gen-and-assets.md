# Image generation & character assets

When an optional image generation model is configured, a user can extract 50/50 or anime-to-real character asset sheets directly from the confirm or workspace view, manage saved character assets as reusable reference images (垫图), and generate images from either the JSON or Short Prompt block into history.

## Sub-features

- `asset-extract-5050` extracts a `50/50 角色` sheet from the source image and stores it in global `assets`.
- `asset-extract-anime2real` extracts a `漫转真人` sheet and stores it in global `assets`.
- `gen-with-reference` picks a saved character asset (or current source / local upload) in the shared reference bar and generates from `按 JSON 提示词生图` and `按精简版提示词生图`.
- `gen-history-sync` appends each generated image to `③ GENERATED · 已生成图片（N，已存入历史）` and persists it on the parent IndexedDB record.
- `asset-manage` uploads a local character asset, stars/pins (`★`), renames, and two-step deletes an asset.

## How to get to it (user POV)

- On the confirm card, click `提取人物资产图（50/50）` or `漫转真人资产图（50/50）`.
- In the compiled workspace, use top buttons `提取人物资产图` / `漫转真人资产图`, the `垫图参考:` bar, `+ 上传人物资产`, and the `生成图片` buttons under `① JSON PROMPT` and `② SHORT PROMPT`.
- In `HISTORY → 人物资产`, upload, rename (`✎`), star (`☆`/`★`), download (`↓ 下载 PNG`), or delete assets.

## Driving it with control-caibi

Preconditions:

- Isolated run `<run-id>` is healthy (`doctor --run-id <run-id>` returns `"healthy": true`) with known `<serverUrl>`.
- Settings are configured with `BASE URL` = `<serverUrl>/v1`, `API KEY` = `sk-verify-local`, `MODEL` = `qwen-vl-max`, and `IMAGE MODEL` = `gpt-image-mock` (saved via `BYOK SETTINGS`).

- **Extract 50/50 and anime-to-real assets from confirm card**. Trigger HUD and click both extraction buttons. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs trigger --run-id <run-id> --mode alt-rightclick`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "提取人物资产图"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "提取人物资产图"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "人物资产图已存入全局资产库"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "漫转真人资产图"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "漫转真人 "`. Both assets appear in the extracted preview and persist to IndexedDB `assets`.
- **Compile workspace and select a saved asset as reference**. Click `开始 Vision LLM 解构`, expand `按精简版提示词生图`, and pick a saved character card. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "开始 Vision LLM 解构"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "从人物资产库挑选垫图"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --card-title "点击设为垫图" --index 0`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "按精简版提示词生图"`. The reference summary changes from `无垫图` to `垫图: <asset name>`.
- **Generate from Short Prompt and JSON Prompt**. Click `生成图片` (`--index 1` for Short Prompt, `--index 0` for JSON Prompt). Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "生成图片" --index 1`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "已生成图片（1，已存入历史）"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "生成图片" --index 0`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "已生成图片（2，已存入历史）"`. Both generated images appear in `③ GENERATED`.
- **Star and verify assets in History**. Open `历史`, switch to `人物资产 (`, and click `加星并置顶` on the second asset. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "历史"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "人物资产 ("`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "加星并置顶" --index 1`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "★"`. The starred asset moves to the top (`sortOrder: 0`, `starred: true`).
- **Capture proof and side effects**. Capture screenshot, snapshot, and `inspect-state`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs screenshot --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/image-gen-and-assets/01-assets-tab.png"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs snapshot --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/image-gen-and-assets/01-assets-tab.json"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs inspect-state --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/image-gen-and-assets/02-idb-state.json"`. `idb.assetCount === 2`, the top asset has `starred: true`, `idb.records[0].generatedCount === 2` (`["json", "short"]` or `["short", "json"]`), and `mockStats.imageEdits === 4`.

## Gotchas

- `生成图片` appears twice in `HudWorkspace`: `--index 0` belongs to `① JSON PROMPT` and `--index 1` belongs to `② SHORT PROMPT`.
- Clicking `提取人物资产图` when `IMAGE MODEL` is blank intentionally opens `BYOK SETTINGS` with toast `请先在设置中配置可选生图模型` rather than calling any API.
- To verify OpenRouter (`/chat/completions` image fallback) or `/images/generations`-only gateways without changing code, point `IMAGE BASE URL` in Settings to `<serverUrl>/openrouter/v1/chat/completions` or `<serverUrl>/gen-only/v1` and confirm `mockStats.openRouterChat` / `mockStats.genOnly`.
- Delete buttons on asset cards and generated images use two-step confirmation: the first click changes the button to `确认?`, and only a second click deletes the item.
