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

const BADGE_BRIDGE_KEY = Symbol.for('vrc.badge.bridge');
const PASSIVE_CAP: AddEventListenerOptions = { capture: true, passive: true };

export default defineUnlistedScript(() => {
  let badge: HTMLDivElement | null = null;
  let badgeTarget: HTMLElement | null = null;
  let badgeTimer: number | null = null;
  let bound = false;
  let hostApi: BadgeHostApi | null = null;

  const isBadgeNode = (node: Element | null): boolean =>
    Boolean(node && badge && (node === badge || badge.contains(node)));

  const clearBadgeTimer = () => {
    if (badgeTimer) {
      clearTimeout(badgeTimer);
      badgeTimer = null;
    }
  };

  const removeBadge = () => {
    if (badge) {
      badge.remove();
      badge = null;
      badgeTarget = null;
    }
  };

  const showBadge = (el: HTMLElement, src: string) => {
    if (!hostApi) return;
    const api = hostApi;
    const b = document.createElement('div');
    const r = el.getBoundingClientRect();
    b.textContent = '[+]';
    b.dataset.vrcBadge = '1';
    b.title = '传彩笔 CAIBI · 视觉逆向解剖';
    b.style.cssText = `position:fixed;z-index:2147483646;width:24px;height:24px;box-sizing:border-box;background:#09090B;color:#FAFAFA;border:1px solid #FAFAFA;font:700 12px/22px "JetBrains Mono",Consolas,monospace;text-align:center;cursor:pointer;user-select:none;pointer-events:auto;left:${Math.max(0, r.right - 28)}px;top:${Math.max(0, r.top + 4)}px`;
    b.addEventListener('mousedown', (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      const rr = el.getBoundingClientRect();
      api.emitOpen(api.absoluteUrl(src), rr.left + rr.width / 2, rr.top + 8, el);
      removeBadge();
    });
    document.body.appendChild(b);
    badge = b;
    badgeTarget = el;
  };

  // Ticket 10: converge mouseover hit-testing into rAF frames. Sweeping across
  // a complex page fires mouseover per element transition; each hit-test does
  // getBoundingClientRect / getComputedStyle (forced reflow). Collapsing all
  // transitions within one animation frame into a single findFrom caps the
  // layout work at ≤1 per frame.
  let pendingHover: { target: Element | null; x: number; y: number } | null = null;
  let hoverRaf: number | null = null;

  const processHover = () => {
    hoverRaf = null;
    const ev = pendingHover;
    pendingHover = null;
    if (!ev || !hostApi || !hostApi.canShowBadge()) return;
    const found = hostApi.findFrom(ev.target, ev.x, ev.y);
    hostApi.setHovered(found);
    clearBadgeTimer();
    if (!found) {
      removeBadge();
      return;
    }
    if (badge && badgeTarget === found.el) return;
    removeBadge();
    badgeTimer = window.setTimeout(() => {
      badgeTimer = null;
      const cur = hostApi?.getHovered();
      if (hostApi?.canShowBadge() && cur) {
        showBadge(cur.el, cur.src);
      }
    }, 300);
  };

  const onMouseOver = (e: MouseEvent) => {
    if (!hostApi || !hostApi.canShowBadge()) return;
    const target = e.target as Element | null;
    if (isBadgeNode(target)) {
      clearBadgeTimer();
      return;
    }
    pendingHover = { target, x: e.clientX, y: e.clientY };
    if (hoverRaf === null) {
      hoverRaf = requestAnimationFrame(processHover);
    }
  };

  const onMouseOut = (e: MouseEvent) => {
    if (!hostApi || !hostApi.canShowBadge()) return;
    if (isBadgeNode((e.relatedTarget as Element | null) ?? null)) {
      clearBadgeTimer();
      return;
    }
    clearBadgeTimer();
    badgeTimer = window.setTimeout(() => {
      badgeTimer = null;
      removeBadge();
    }, 200);
  };

  const disable = () => {
    if (bound) {
      document.removeEventListener('mouseover', onMouseOver, true);
      document.removeEventListener('mouseout', onMouseOut, true);
      window.removeEventListener('scroll', removeBadge, true);
      window.removeEventListener('resize', removeBadge);
      bound = false;
    }
    if (hoverRaf !== null) {
      cancelAnimationFrame(hoverRaf);
      hoverRaf = null;
    }
    pendingHover = null;
    clearBadgeTimer();
    removeBadge();
    hostApi = null;
  };

  const bridge: BadgeBridge = {
    enable(api) {
      hostApi = api;
      if (bound) return;
      document.addEventListener('mouseover', onMouseOver, PASSIVE_CAP);
      document.addEventListener('mouseout', onMouseOut, PASSIVE_CAP);
      window.addEventListener('scroll', removeBadge, PASSIVE_CAP);
      window.addEventListener('resize', removeBadge, { passive: true });
      bound = true;
    },
    disable,
  };

  (globalThis as Record<symbol, BadgeBridge>)[BADGE_BRIDGE_KEY] = bridge;
});
