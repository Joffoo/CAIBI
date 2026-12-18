import type { TriggerMode } from '../../utils/types';

interface Found {
  el: HTMLElement;
  src: string;
}

interface BadgeHostApi {
  findFrom: (target: Element | null, x?: number, y?: number) => Found | null;
  absoluteUrl: (src: string) => string;
  emitOpen: (src: string | undefined, x: number, y: number, targetEl?: HTMLElement) => void;
  setHovered: (found: Found | null) => void;
  getHovered: () => Found | null;
  canShowBadge: () => boolean;
}

interface BadgeBridge {
  enable: (api: BadgeHostApi) => void;
  disable: () => void;
}

const SETTINGS_KEY = 'vrc_settings';
const BADGE_BRIDGE_KEY = Symbol.for('vrc.badge.bridge');

let lastMouse = { x: window.innerWidth / 2, y: 80 };
let hovered: Found | null = null;
let triggerMode: TriggerMode = 'shortcut';

export function getLastMouse(): { x: number; y: number } {
  return lastMouse;
}

export function getLastHoveredSrc(): string | undefined {
  return hovered ? absoluteUrl(hovered.src) : undefined;
}

export function getLastHoveredElement(srcUrl?: string): HTMLElement | undefined {
  if (hovered && (!srcUrl || absoluteUrl(hovered.src) === srcUrl)) {
    return hovered.el;
  }
  const underCursor = findFrom(
    document.elementFromPoint(lastMouse.x, lastMouse.y),
    lastMouse.x,
    lastMouse.y,
  );
  if (underCursor && (!srcUrl || absoluteUrl(underCursor.src) === srcUrl)) {
    return underCursor.el;
  }
  if (srcUrl) {
    for (const img of document.images) {
      const s = img.currentSrc || img.src;
      if (s && absoluteUrl(s) === srcUrl && img.complete && img.naturalWidth > 0) {
        return img;
      }
    }
  }
  return undefined;
}

function parseMode(raw: unknown): TriggerMode {
  return raw === 'badge' || raw === 'both' ? raw : 'shortcut';
}

function emitOpen(
  src: string | undefined,
  x: number,
  y: number,
  targetEl?: HTMLElement,
): void {
  window.dispatchEvent(
    new CustomEvent('vrc:open', { detail: { srcUrl: src, targetEl, x, y } }),
  );
}

export function setupTriggers(): () => void {
  let disposed = false;
  let badgeBridge: BadgeBridge | null = null;
  let badgeLoadPromise: Promise<void> | null = null;

  const hostApi: BadgeHostApi = {
    findFrom,
    absoluteUrl,
    emitOpen,
    setHovered: (found) => {
      hovered = found;
    },
    getHovered: () => hovered,
    canShowBadge: () => !disposed && triggerMode !== 'shortcut',
  };

  const syncHover = () => {
    const wantBadge = !disposed && triggerMode !== 'shortcut';
    if (wantBadge) {
      if (badgeBridge) {
        badgeBridge.enable(hostApi);
        return;
      }
      if (!badgeLoadPromise) {
        badgeLoadPromise = (async () => {
          const url = chrome.runtime.getURL('/badge.js' as never);
          await import(/* @vite-ignore */ url);
          const bridge = (globalThis as Record<symbol, BadgeBridge | undefined>)[BADGE_BRIDGE_KEY];
          if (bridge) {
            badgeBridge = bridge;
            if (!disposed && triggerMode !== 'shortcut') {
              bridge.enable(hostApi);
            }
          }
        })().catch(() => {
          badgeLoadPromise = null;
        });
      }
    } else {
      hovered = null;
      badgeBridge?.disable();
    }
  };

  const onMouseMove = (e: MouseEvent) => {
    lastMouse = { x: e.clientX, y: e.clientY };
  };

  const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (disposed || area !== 'local' || !changes[SETTINGS_KEY]) return;
    const next = changes[SETTINGS_KEY].newValue as { triggerMode?: unknown } | undefined;
    triggerMode = parseMode(next?.triggerMode);
    syncHover();
  };

  chrome.storage.local
    .get(SETTINGS_KEY)
    .then((obj) => {
      if (disposed) return;
      const stored = obj[SETTINGS_KEY] as { triggerMode?: unknown } | undefined;
      triggerMode = parseMode(stored?.triggerMode);
      syncHover();
    })
    .catch(() => {});

  chrome.storage.onChanged.addListener(onStorage);
  document.addEventListener('mousemove', onMouseMove, { capture: true, passive: true });
  document.addEventListener('contextmenu', onContextMenu, true);
  document.addEventListener('keydown', onKeyDown, true);

  return () => {
    disposed = true;
    chrome.storage.onChanged.removeListener(onStorage);
    triggerMode = 'shortcut';
    syncHover();
    document.removeEventListener('mousemove', onMouseMove, true);
    document.removeEventListener('contextmenu', onContextMenu, true);
    document.removeEventListener('keydown', onKeyDown, true);
  };
}

/** Ticket 10: per-element background-image src resolution cache (WeakMap) so
 * repeated hover sweeps skip the getComputedStyle scan for already-seen nodes.
 * <img> elements are not cached: currentSrc/src are cheap property reads that
 * may legitimately change once the image finishes loading. */
const bgSrcCache = new WeakMap<HTMLElement, string | null>();

function resolveSrc(el: HTMLElement): string | null {
  if (el instanceof HTMLImageElement) {
    return el.currentSrc || el.src || null;
  }
  if (bgSrcCache.has(el)) return bgSrcCache.get(el) ?? null;
  const bg = getComputedStyle(el).backgroundImage;
  const m = bg && bg !== 'none' ? bg.match(/url\((["']?)([^"')]+)\1\)/) : null;
  const out = m?.[2] && m[2] !== 'none' ? m[2] : null;
  bgSrcCache.set(el, out);
  return out;
}

function matchElement(node: Element | null): Found | null {
  if (!(node instanceof HTMLElement)) return null;
  const src = resolveSrc(node);
  if (!src) return null;
  const r = node.getBoundingClientRect();
  const visible = r.width >= 40 && r.height >= 40;
  const bigEnough = r.width >= 150 && r.height >= 150;
  return visible && (node instanceof HTMLImageElement || bigEnough) ? { el: node, src } : null;
}

function findFrom(target: Element | null, x?: number, y?: number): Found | null {
  if (target?.closest('vrc-hud')) return null;

  let node: Element | null = target;
  while (node && node !== document.documentElement) {
    const hit = matchElement(node);
    if (hit) return hit;
    node = node.parentElement;
  }

  if (x !== undefined && y !== undefined) {
    for (const el of document.elementsFromPoint(x, y)) {
      if (el.hasAttribute('data-vrc-badge')) continue;
      if (el.closest('vrc-hud')) return null;
      const hit = matchElement(el);
      if (hit) return hit;
    }
  }
  return null;
}

function absoluteUrl(src: string): string {
  try {
    return new URL(src, location.href).toString();
  } catch {
    return src;
  }
}

function onContextMenu(e: MouseEvent): void {
  if (!e.altKey || triggerMode === 'badge') return;
  e.preventDefault();
  e.stopPropagation();
  const found = findFrom(e.target as Element | null, e.clientX, e.clientY);
  hovered = found;
  emitOpen(found ? absoluteUrl(found.src) : undefined, e.clientX, e.clientY, found?.el);
}

function onKeyDown(e: KeyboardEvent): void {
  if (!e.altKey || triggerMode === 'badge') return;
  if (e.key !== 'q' && e.key !== 'Q') return;
  e.preventDefault();
  e.stopPropagation();
  const found =
    hovered ??
    findFrom(document.elementFromPoint(lastMouse.x, lastMouse.y), lastMouse.x, lastMouse.y);
  emitOpen(found ? absoluteUrl(found.src) : undefined, lastMouse.x, lastMouse.y, found?.el);
}
