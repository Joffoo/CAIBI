# Global IndexedDB history drawer

The History drawer lets a user browse extension-origin IndexedDB records, generated images, and character assets across page reloads, filter records by keyword or 12 color families, restore any past record into the workspace, and safely delete items or clear history behind two-step confirmations.

## Sub-features

- `history-reload-persistence` loads previously compiled records, generated images, and character assets after a full page reload.
- `history-filter` filters `解剖记录` by keyword and 12 color-family chips (`全部`, `红`, `橙`, `黄`, `绿`, `青`, `蓝`, `紫`, `粉`, `棕`, `黑`, `灰`, `白`) including an empty-match state.
- `history-open-parent` clicks a record row or `生成图片` item to restore its parent workspace and `③ GENERATED` gallery.
- `history-confirm-delete-generated` requires a second click (`确认?`) to delete a generated image and live-syncs the open workspace counter.
- `history-confirm-clear-all` requires a second click (`确认清空?`) before clearing all records (while preserving `人物资产`).

## How to get to it (user POV)

- Click `历史` in the HUD header bar.
- Click `打开历史记录` in the idle workbench.

## Driving it with control-caibi

Preconditions:

- Isolated run `<run-id>` is healthy (`doctor --run-id <run-id>` returns `"healthy": true`).
- At least one compiled record with 2 generated images (`JSON` and `精简版`) and at least one character asset exist in IndexedDB (for example, right after running `image-gen-and-assets`).

- **Reload and open History drawer**. Reload the page, re-trigger HUD, and open `历史`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs reload --run-id <run-id>`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs trigger --run-id <run-id> --mode alt-q`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "HARD FACTS"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "历史"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "瑞士平面海报 · Verify"`. The `解剖记录 (1)` tab lists the persisted record.
- **Filter by keyword and empty state**. Search for a non-matching term, verify empty state, then clear search. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs fill --run-id <run-id> --placeholder "搜索关键词" --value "nonexistent-xyz"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "无匹配的历史记录"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs fill --run-id <run-id> --placeholder "搜索关键词" --value ""`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "瑞士平面海报 · Verify"`. Filtering never mutates stored records.
- **Open parent record from Generated tab**. Switch to `生成图片 (`, verify both entries, and click a row to restore the workspace. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "生成图片 ("`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "生成图片 (2)"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --card-title "点击打开所属解剖记录" --index 0`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "已生成图片（2，已存入历史）"`. The drawer closes and `HudWorkspace` displays both persisted images.
- **Two-step delete a generated image with live workspace sync**. Reopen `历史` → `生成图片 (`, click `删除生成图片` once to verify `确认?` does not delete yet, then click `确认?`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "历史"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "生成图片 ("`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "删除生成图片" --index 0`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "确认?"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs click --run-id <run-id> --text "确认?"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs wait --run-id <run-id> --text "生成图片 (1)"`. Both the drawer tab (`生成图片 (1)`) and the open workspace behind it (`已生成图片（1，已存入历史）`) decrement to 1.
- **Capture persistence and deletion proof**. Capture screenshot, snapshot, and `inspect-state`. Run `node .agents/skills/verify-caibi/scripts/control-caibi.mjs screenshot --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/history-drawer/01-synced-delete.png"`, `node .agents/skills/verify-caibi/scripts/control-caibi.mjs snapshot --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/history-drawer/01-synced-delete.json"`, and `node .agents/skills/verify-caibi/scripts/control-caibi.mjs inspect-state --run-id <run-id> --out ".scratch/verify-caibi/evidence/<run-id>/history-drawer/02-idb-state.json"`. `idb.records[0].generatedCount === 1` confirms the deletion persisted in IndexedDB.

## Gotchas

- `确认?` and `确认清空?` auto-reset after 3 seconds; issue the second click immediately after waiting for the confirm label.
- Switching records from `HistoryDrawer` is intentionally blocked while a compile or character-asset extraction is in flight (`当前正在解构或提取中，请稍候再切换记录`).
- Clicking `CLEAR` → `确认清空?` clears only `records` (`解剖记录` and their `生成图片`); global `人物资产` in `assets` remain intact.
- Because `HistoryDrawer` overlays the HUD, use `--last` when clicking `关闭` to close only the drawer instead of the entire HUD.
