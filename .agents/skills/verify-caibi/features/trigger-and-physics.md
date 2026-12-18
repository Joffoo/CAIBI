# Trigger & 0-token physics

Triggering 传彩笔 CAIBI on any webpage image or local/URL source opens the floating HUD, immediately computes 0-token local physics (`HARD FACTS`), and pauses at the manual confirmation gate without calling any LLM.

## Sub-features

- `trigger-alt-rightclick` opens the HUD on a hovered webpage image via `Alt + Right-Click`.
- `trigger-alt-q` opens the HUD on the last hovered webpage image via `Alt + Q`.
- `trigger-badge` shows the floating `[+]` badge after hovering when badge mode is enabled and opens the HUD on click.
- `trigger-workbench-inputs` analyzes a local image file or pasted image URL from the idle workbench.
- `physics-hard-facts` renders image dimensions, simplified aspect ratio, `--ar` tag, 5-color Hex palette, and luminance distribution (`SHADOWS` / `MIDTONES` / `HIGHLIGHTS` / `σ` / lighting key) with zero LLM requests.
- `confirm-gate` holds in manual confirmation state and dismisses cleanly via `关闭` or `Escape`.

## How to get to it (user POV)

- Hover a webpage image and press `Alt + Right-Click` (enabled in `shortcut` and `both` trigger modes).
- Hover a webpage image and press `Alt + Q` (enabled in `shortcut` and `both` trigger modes).
- Enable `悬浮 [+] 徽章` or `两者同时启用` in Settings, hover a webpage image for ~300 ms, and click the `[+]` badge.
- Right-click a webpage image and choose Chrome's context menu item `传彩笔 CAIBI · 视觉逆向解剖`.
- Click the Chrome toolbar extension icon to open the idle workbench (`上传本地图片分析`, drag-and-drop onto the HUD, or paste an image URL and click `分析`).

## Driving it with control-caibi

Preconditions:

- Isolated run `<run-id>` is healthy (`doctor --run-id <run-id>` returns `"healthy": true`) with clean baseline state.
- `#target` displays `test/fixtures/test-image.jpg` (800×600).

- **Trigger with Alt+RightClick**. Hover `#target` and send `Alt + Right-Click`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs trigger --run-id <run-id> --mode alt-rightclick` then `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "开始 Vision LLM 解构"`. The HUD opens showing `传彩笔 CAIBI`, `HARD FACTS`, `800×600`, `4:3`, `--ar 4:3`, five `#XXXXXX` Hex swatches, `SHADOWS`, `MIDTONES`, `HIGHLIGHTS`, and `0-TOKEN 物理事实已就绪 · 请选择下一步操作`.
- **Capture confirm-gate proof**. Capture the HUD state, screenshot, and read-only side effects. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs snapshot --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/trigger-and-physics/01-alt-rightclick.json"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs screenshot --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/trigger-and-physics/01-alt-rightclick.png"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs inspect-state --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/trigger-and-physics/02-zero-llm-state.json"`. The snapshot contains at least five 6-digit Hex codes and `--ar`, and `mockStats.visionSse` is `0`.
- **Dismiss with Escape and re-trigger with Alt+Q**. Press `Escape` to close, then press `Alt + Q` over `#target`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs press --run-id <run-id> --key "Escape"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "HARD FACTS" --absent`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs trigger --run-id <run-id> --mode alt-q`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "HARD FACTS"`. The HUD closes on `Escape` and reopens to the same `HARD FACTS` confirm card via `Alt + Q`.
- **Verify floating badge entry**. Open Settings, switch trigger mode to `两者同时启用`, save, close HUD, then trigger the `[+]` badge. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "设置"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "两者同时启用"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "SAVE SETTINGS"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "关闭"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs trigger --run-id <run-id> --mode badge`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "HARD FACTS"`. The `[+]` badge appears on hover and clicking it opens the HUD confirm state.
- **Verify workbench local upload and URL analysis**. Close HUD, open the idle workbench, upload `test/fixtures/test-image.jpg`, then repeat with `<serverUrl>/img.jpg`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "关闭"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs trigger --run-id <run-id> --mode open-workbench`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "上传本地图片分析"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs upload --run-id <run-id> --file "test/fixtures/test-image.jpg" --index 0`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "800×600"`. Then reopen workbench, run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs fill --run-id <run-id> --placeholder "https://..." --value "<serverUrl>/img.jpg"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "分析" --exact`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "HARD FACTS"`. Both paths reach the `HARD FACTS` confirm card with `800×600` and `4:3`.

## Gotchas

- Default `triggerMode` is `shortcut`, so `[+]` badge will never appear until the user saves `悬浮 [+] 徽章` or `两者同时启用`.
- Chrome's native context menu (`传彩笔 CAIBI · 视觉逆向解剖`) and toolbar icon click live outside web DOM; `--mode open-workbench` is a documented stand-in for the toolbar icon and cannot claim native browser-chrome click coverage.
- Triggering `Alt + Right-Click` or `Alt + Q` away from any qualifying image (`< 40×40` `<img>` or `< 150×150` CSS background) intentionally shows an error card instead of `HARD FACTS`.
- Always check `mockStats.visionSse === 0` in `inspect-state` to prove the manual confirm gate truly prevents unprompted LLM calls.
