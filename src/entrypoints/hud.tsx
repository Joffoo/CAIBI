import { createRoot, type Root } from 'react-dom/client';
import type { ContentScriptContext } from 'wxt/client';
import hudCss from '../assets/content.css?inline';
import { HudApp } from '../components/HudApp';
import type { OpenHudDetail } from '../utils/types';

interface HudBridge {
  mount: (ctx: ContentScriptContext) => Promise<void>;
  open: (detail: OpenHudDetail) => void;
}

const HUD_BRIDGE_KEY = Symbol.for('vrc.hud.bridge');

export default defineUnlistedScript(() => {
  let openHandler: ((detail: OpenHudDetail) => void) | null = null;
  let readyResolve: (() => void) | null = null;
  let mounted = false;

  const registerOpenHandler = (fn: ((detail: OpenHudDetail) => void) | null) => {
    openHandler = fn;
    if (fn && readyResolve) {
      const resolve = readyResolve;
      readyResolve = null;
      resolve();
    }
  };

  const bridge: HudBridge = {
    async mount(ctx: ContentScriptContext): Promise<void> {
      if (mounted) return;
      mounted = true;
      const readyPromise = new Promise<void>((resolve) => {
        readyResolve = resolve;
      });
      try {
        const ui = await createShadowRootUi<Root>(ctx, {
          name: 'vrc-hud',
          position: 'inline',
          anchor: 'body',
          css: hudCss.replaceAll(':root', ':host'),
          onMount: (container) => {
            container.id = 'vrc-hud-container';
            container.style.cssText = 'position:static;display:contents;';
            const root = createRoot(container);
            root.render(<HudApp onRegisterOpen={registerOpenHandler} />);
            return root;
          },
          onRemove: (root) => {
            mounted = false;
            openHandler = null;
            root?.unmount();
          },
        });
        ui.mount();
        await readyPromise;
      } catch (err) {
        mounted = false;
        readyResolve = null;
        throw err;
      }
    },
    open(detail: OpenHudDetail): void {
      openHandler?.(detail);
    },
  };

  (globalThis as Record<symbol, HudBridge>)[HUD_BRIDGE_KEY] = bridge;
});
