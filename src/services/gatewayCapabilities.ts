/**
 * Self-learning gateway capability cache (Ticket 08).
 *
 * Remembers, per gateway + model (+ reference-image presence), which endpoint
 * route / request shape was verified to work, so later requests skip the
 * blind multi-endpoint probing chain entirely. Stored in
 * `chrome.storage.session` (service-worker scoped, survives SW restarts),
 * entries expire after 24h. Any later 400/404/405/422/501 on a cached route
 * invalidates the entry so the full fallback chain runs again seamlessly.
 */

const CAP_TTL_MS = 24 * 60 * 60 * 1000;
const STORE_KEY = 'vrc_gateway_capabilities';

/** Vision LLM capability: resolved versioned base + response_format support. */
export interface VisionGatewayCapability {
  versionedBase: string;
  jsonFormat: boolean;
  ts: number;
}

/** Which image-gen route (and chat modalities shape) was verified to work. */
export type ImageGenRoute =
  | { kind: 'images-edits' }
  | { kind: 'images-edits-no-format' }
  | { kind: 'images-generations' }
  | { kind: 'images-generations-no-format' }
  | { kind: 'chat'; modalities?: string[] };

export interface ImageGenGatewayCapability {
  versionedBase: string;
  route: ImageGenRoute;
  ts: number;
}

interface CapabilityStore {
  vision?: Record<string, VisionGatewayCapability>;
  imageGen?: Record<string, ImageGenGatewayCapability>;
}

/** Statuses that prove a cached route is stale and must be invalidated. */
export const INVALIDATING_STATUS = new Set([400, 404, 405, 422, 501]);

let memStore: CapabilityStore | null = null;
let readPromise: Promise<CapabilityStore> | null = null;

function sessionArea(): chrome.storage.StorageArea | null {
  try {
    return chrome.storage?.session ?? null;
  } catch {
    return null;
  }
}

async function ensureStore(): Promise<CapabilityStore> {
  if (memStore) return memStore;
  if (!readPromise) {
    readPromise = (async () => {
      const area = sessionArea();
      if (area) {
        try {
          const obj = await area.get(STORE_KEY);
          const store = obj?.[STORE_KEY] as CapabilityStore | undefined;
          if (store && typeof store === 'object') {
            memStore = store;
            return store;
          }
        } catch {
          /* storage unavailable — memory-only fallback */
        }
      }
      memStore = {};
      return memStore;
    })();
  }
  return readPromise;
}

function persistStore(store: CapabilityStore): void {
  const area = sessionArea();
  if (!area) return;
  area.set({ [STORE_KEY]: store }).catch(() => {
    /* persistence is best-effort; memory copy stays authoritative for the session */
  });
}

async function updateStore(mutate: (store: CapabilityStore) => void): Promise<void> {
  const store = await ensureStore();
  mutate(store);
  persistStore(store);
}

function isFresh(ts: number): boolean {
  return Number.isFinite(ts) && Date.now() - ts < CAP_TTL_MS;
}

const visionKey = (baseUrl: string, model: string) => `vision|${baseUrl}|${model}`;
const imageGenKey = (baseUrl: string, model: string, hasRef: boolean) =>
  `imageGen|${baseUrl}|${model}|${hasRef ? 'ref' : 'plain'}`;

export async function getVisionCapability(
  baseUrl: string,
  model: string,
): Promise<VisionGatewayCapability | null> {
  const store = await ensureStore();
  const cap = store.vision?.[visionKey(baseUrl, model)];
  return cap && isFresh(cap.ts) ? cap : null;
}

export function setVisionCapability(
  baseUrl: string,
  model: string,
  cap: Omit<VisionGatewayCapability, 'ts'>,
): void {
  void updateStore((store) => {
    store.vision = store.vision ?? {};
    store.vision[visionKey(baseUrl, model)] = { ...cap, ts: Date.now() };
  });
}

export function invalidateVisionCapability(baseUrl: string, model: string): void {
  void updateStore((store) => {
    if (store.vision) delete store.vision[visionKey(baseUrl, model)];
  });
}

export async function getImageGenCapability(
  baseUrl: string,
  model: string,
  hasRef: boolean,
): Promise<ImageGenGatewayCapability | null> {
  const store = await ensureStore();
  const cap = store.imageGen?.[imageGenKey(baseUrl, model, hasRef)];
  return cap && isFresh(cap.ts) ? cap : null;
}

export function setImageGenCapability(
  baseUrl: string,
  model: string,
  hasRef: boolean,
  cap: Omit<ImageGenGatewayCapability, 'ts'>,
): void {
  void updateStore((store) => {
    store.imageGen = store.imageGen ?? {};
    store.imageGen[imageGenKey(baseUrl, model, hasRef)] = { ...cap, ts: Date.now() };
  });
}

export function invalidateImageGenCapability(
  baseUrl: string,
  model: string,
  hasRef: boolean,
): void {
  void updateStore((store) => {
    if (store.imageGen) delete store.imageGen[imageGenKey(baseUrl, model, hasRef)];
  });
}
