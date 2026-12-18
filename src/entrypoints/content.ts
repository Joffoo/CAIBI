import type { ContentScriptContext } from 'wxt/client';
import type { OpenHudDetail } from '../utils/types';
import {
  getLastHoveredElement,
  getLastHoveredSrc,
  getLastMouse,
  setupTriggers,
} from './content/triggers';

interface HudBridge {
  mount: (ctx: ContentScriptContext) => Promise<void>;
  open: (detail: OpenHudDetail) => void;
}

const HUD_BRIDGE_KEY = Symbol.for('vrc.hud.bridge');

export default defineContentScript({
  matches: ['<all_urls>'],
  main(ctx) {
    let hudBridge: HudBridge | null = null;
    let mountPromise: Promise<void> | null = null;
    let pendingOpen: OpenHudDetail | null = null;
    let disposed = false;

    const triggerOpen = (detail: OpenHudDetail) => {
      if (disposed) return;
      if (hudBridge) {
        hudBridge.open(detail);
        return;
      }
      pendingOpen = detail;
      if (!mountPromise) {
        mountPromise = (async () => {
          const url = chrome.runtime.getURL('/hud.js' as never);
          await import(/* @vite-ignore */ url);
          if (disposed) return;
          const bridge = (globalThis as Record<symbol, HudBridge | undefined>)[HUD_BRIDGE_KEY];
          if (!bridge) {
            throw new Error('HUD bridge unavailable');
          }
          await bridge.mount(ctx);
          if (disposed) return;
          hudBridge = bridge;
          const next = pendingOpen;
          pendingOpen = null;
          if (next) {
            bridge.open(next);
          }
        })().catch((err) => {
          mountPromise = null;
          throw err;
        });
      }
    };

    const onVrcOpen = (e: Event) => {
      const detail = (e as CustomEvent<OpenHudDetail>).detail ?? {};
      triggerOpen(detail);
    };

    const onRuntimeMessage = (msg: { type?: string; srcUrl?: string }) => {
      if (msg?.type === 'OPEN_HUD') {
        const pos = getLastMouse();
        const srcUrl = msg.srcUrl ?? getLastHoveredSrc();
        triggerOpen({
          srcUrl,
          targetEl: getLastHoveredElement(srcUrl),
          fromAction: !msg.srcUrl,
          x: pos.x,
          y: pos.y,
        });
      }
    };

    const teardownTriggers = setupTriggers();
    window.addEventListener('vrc:open', onVrcOpen);
    chrome.runtime.onMessage.addListener(onRuntimeMessage);

    ctx.onInvalidated(() => {
      disposed = true;
      pendingOpen = null;
      teardownTriggers();
      window.removeEventListener('vrc:open', onVrcOpen);
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    });
  },
});
