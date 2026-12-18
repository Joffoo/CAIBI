import type { PhysicsResult } from '../utils/types';
import { blobToBase64 } from '../utils/base64';
import { inspectRgbaPhysics } from '../utils/imagePhysics';

const MAX_EDGE = 1024;
const THUMB_EDGE = 256;
const PHYSICS_EDGE = 100;
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
const PASSTHROUGH_MAX_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const ALPHA_THRESHOLD = 250;
const JPEG_QUALITY = 0.88;
const THUMB_JPEG_QUALITY = 0.82;
const PASSTHROUGH_MIMES = new Set(['image/jpeg', 'image/webp']);
const LRU_MAX_ENTRIES = 12;
const LRU_MAX_BYTES = 30 * 1024 * 1024;
const RASTER_DATA_URL_RE = /^data:image\/(jpeg|jpg|png|webp|gif);base64,/i;

export interface CachedImageEntry {
  token: string;
  url: string;
  blob: Blob;
  mime: string;
  width: number;
  height: number;
  physics: PhysicsResult;
  thumbnail: string;
  hasTransparency: boolean;
  encodedDataUrl?: string;
  bytes: number;
}

export type AnalyzeImageUrlResult =
  | {
      needsDomRasterize?: false;
      imageToken: string;
      physics: PhysicsResult;
      thumbnail: string;
    }
  | {
      needsDomRasterize: true;
      dataUrl: string;
    };

export interface ImageSourceInput {
  dataUrl?: string;
  imageToken?: string;
  srcUrl?: string;
}

const cacheByUrl = new Map<string, CachedImageEntry>();
const urlByToken = new Map<string, string>();
const inFlightAnalyze = new Map<string, Promise<AnalyzeImageUrlResult>>();
let totalCacheBytes = 0;

function normalizeImageMime(blobType: string, url: string): string {
  const raw = (blobType || /^data:([^;,]+)/i.exec(url)?.[1] || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  return raw === 'image/jpg' ? 'image/jpeg' : raw;
}

function hasTransparentPixels(
  ctx: OffscreenCanvasRenderingContext2D,
  width: number,
  height: number,
): boolean {
  const data = ctx.getImageData(0, 0, width, height).data;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < ALPHA_THRESHOLD) return true;
  }
  return false;
}

function touchEntry(entry: CachedImageEntry): CachedImageEntry {
  cacheByUrl.delete(entry.url);
  cacheByUrl.set(entry.url, entry);
  return entry;
}

function deleteEntry(url: string): void {
  const existing = cacheByUrl.get(url);
  if (!existing) return;
  cacheByUrl.delete(url);
  urlByToken.delete(existing.token);
  totalCacheBytes = Math.max(0, totalCacheBytes - existing.bytes);
}

function evictOverflow(): void {
  while ((cacheByUrl.size > LRU_MAX_ENTRIES || totalCacheBytes > LRU_MAX_BYTES) && cacheByUrl.size > 0) {
    const oldestKey = cacheByUrl.keys().next().value as string | undefined;
    if (!oldestKey) break;
    deleteEntry(oldestKey);
  }
}

function storeEntry(entry: CachedImageEntry): void {
  if (entry.bytes > LRU_MAX_BYTES) return;
  deleteEntry(entry.url);
  cacheByUrl.set(entry.url, entry);
  urlByToken.set(entry.token, entry.url);
  totalCacheBytes += entry.bytes;
  evictOverflow();
}

function updateEntryEncoded(entry: CachedImageEntry, encodedDataUrl: string): void {
  const nextBytes = entry.blob.size + encodedDataUrl.length;
  const delta = nextBytes - entry.bytes;
  entry.encodedDataUrl = encodedDataUrl;
  entry.bytes = nextBytes;
  if (cacheByUrl.has(entry.url)) {
    totalCacheBytes = Math.max(0, totalCacheBytes + delta);
    touchEntry(entry);
    evictOverflow();
  }
}

function getByUrl(url: string): CachedImageEntry | undefined {
  const entry = cacheByUrl.get(url);
  return entry ? touchEntry(entry) : undefined;
}

function getByToken(token: string): CachedImageEntry | undefined {
  const url = urlByToken.get(token);
  if (!url) return undefined;
  return getByUrl(url);
}

async function fetchImageBlob(url: string): Promise<Blob> {
  if (!/^https?:|^data:|^blob:/i.test(url)) {
    throw new Error(`不支持的图像 URL: ${url.slice(0, 80)}`);
  }
  let res = await fetch(url, {
    credentials: 'omit',
    mode: 'cors',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok && /^https?:/i.test(url)) {
    try {
      const retry = await fetch(url, {
        credentials: 'include',
        mode: 'cors',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (retry.ok) res = retry;
    } catch {
    }
  }
  if (!res.ok) throw new Error(`图像抓取失败 HTTP ${res.status}`);
  const blob = await res.blob();
  if (blob.size > MAX_IMAGE_BYTES) {
    throw new Error(`图像体积超过 30MB 上限 (${Math.round(blob.size / (1024 * 1024))}MB)`);
  }
  return blob;
}

async function computePhysicsAndThumbnail(
  bmp: ImageBitmap,
  origWidth: number,
  origHeight: number,
): Promise<{ physics: PhysicsResult; thumbnail: string; hasTransparency: boolean }> {
  const pScale = Math.min(1, PHYSICS_EDGE / Math.max(origWidth, origHeight));
  const pw = Math.max(1, Math.round(origWidth * pScale));
  const ph = Math.max(1, Math.round(origHeight * pScale));
  const pCanvas = new OffscreenCanvas(pw, ph);
  const pCtx = pCanvas.getContext('2d', { willReadFrequently: true });
  if (!pCtx) throw new Error('OffscreenCanvas 2D 上下文不可用');
  pCtx.drawImage(bmp, 0, 0, pw, ph);
  const rgba = pCtx.getImageData(0, 0, pw, ph).data;
  const inspection = inspectRgbaPhysics(rgba, origWidth, origHeight);

  const tScale = Math.min(1, THUMB_EDGE / Math.max(origWidth, origHeight));
  const tw = Math.max(1, Math.round(origWidth * tScale));
  const th = Math.max(1, Math.round(origHeight * tScale));
  const tCanvas = new OffscreenCanvas(tw, th);
  const tCtx = tCanvas.getContext('2d');
  if (!tCtx) throw new Error('OffscreenCanvas 2D 上下文不可用');
  tCtx.drawImage(bmp, 0, 0, tw, th);
  const thumbBlob = await tCanvas.convertToBlob({
    type: 'image/jpeg',
    quality: THUMB_JPEG_QUALITY,
  });
  const thumbnail = `data:image/jpeg;base64,${await blobToBase64(thumbBlob)}`;
  return {
    physics: inspection.physics,
    thumbnail,
    hasTransparency: inspection.hasTransparency,
  };
}

async function encodeBitmapForUpstream(
  bmp: ImageBitmap,
  blob: Blob,
  normalizedMime: string,
  origWidth: number,
  origHeight: number,
): Promise<string> {
  if (
    Math.max(origWidth, origHeight) <= MAX_EDGE &&
    PASSTHROUGH_MIMES.has(normalizedMime) &&
    blob.size <= PASSTHROUGH_MAX_BYTES
  ) {
    return `data:${normalizedMime};base64,${await blobToBase64(blob)}`;
  }

  const scale = Math.min(1, MAX_EDGE / Math.max(origWidth, origHeight));
  const w = Math.max(1, Math.round(origWidth * scale));
  const h = Math.max(1, Math.round(origHeight * scale));
  const mayHaveAlpha = normalizedMime !== 'image/jpeg';
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', mayHaveAlpha ? { willReadFrequently: true } : undefined);
  if (!ctx) throw new Error('OffscreenCanvas 2D 上下文不可用');
  ctx.drawImage(bmp, 0, 0, w, h);

  const outType = mayHaveAlpha && hasTransparentPixels(ctx, w, h) ? 'image/png' : 'image/jpeg';
  const out = await canvas.convertToBlob(
    outType === 'image/png' ? { type: 'image/png' } : { type: 'image/jpeg', quality: JPEG_QUALITY },
  );
  const finalBlob =
    outType === 'image/png' && normalizedMime === 'image/png' && scale === 1 && out.size > blob.size
      ? blob
      : out;
  return `data:${outType};base64,${await blobToBase64(finalBlob)}`;
}

async function encodeEntryDataUrl(entry: CachedImageEntry): Promise<string> {
  if (entry.encodedDataUrl) return entry.encodedDataUrl;
  const bmp = await createImageBitmap(entry.blob);
  try {
    const dataUrl = await encodeBitmapForUpstream(
      bmp,
      entry.blob,
      entry.mime,
      entry.width,
      entry.height,
    );
    updateEntryEncoded(entry, dataUrl);
    return dataUrl;
  } finally {
    bmp.close();
  }
}

export async function analyzeImageUrl(url: string): Promise<AnalyzeImageUrlResult> {
  const cached = getByUrl(url);
  if (cached) {
    return {
      imageToken: cached.token,
      physics: cached.physics,
      thumbnail: cached.thumbnail,
    };
  }

  const existing = inFlightAnalyze.get(url);
  if (existing) return existing;

  const task = (async (): Promise<AnalyzeImageUrlResult> => {
    const blob = await fetchImageBlob(url);
    const normalizedMime = normalizeImageMime(blob.type, url);

    let bmp: ImageBitmap | null = null;
    try {
      bmp = await createImageBitmap(blob);
    } catch {
      bmp = null;
    }

    if (!bmp) {
      const mime = normalizedMime || 'image/svg+xml';
      return {
        needsDomRasterize: true,
        dataUrl: `data:${mime};base64,${await blobToBase64(blob)}`,
      };
    }

    try {
      const origWidth = bmp.width;
      const origHeight = bmp.height;
      if (!origWidth || !origHeight) throw new Error('无法读取图像尺寸');
      const { physics, thumbnail, hasTransparency } = await computePhysicsAndThumbnail(
        bmp,
        origWidth,
        origHeight,
      );
      const token = crypto.randomUUID();
      const entry: CachedImageEntry = {
        token,
        url,
        blob,
        mime: normalizedMime,
        width: origWidth,
        height: origHeight,
        physics,
        thumbnail,
        hasTransparency,
        bytes: blob.size,
      };
      storeEntry(entry);
      return {
        imageToken: token,
        physics,
        thumbnail,
      };
    } finally {
      bmp.close();
    }
  })().finally(() => {
    inFlightAnalyze.delete(url);
  });

  inFlightAnalyze.set(url, task);
  return task;
}

export async function resolveImageDataUrl(source: ImageSourceInput): Promise<string> {
  if (source.dataUrl && RASTER_DATA_URL_RE.test(source.dataUrl)) {
    return source.dataUrl;
  }

  const cached =
    (source.imageToken ? getByToken(source.imageToken) : undefined) ??
    (source.srcUrl ? getByUrl(source.srcUrl) : undefined);

  if (cached) {
    return encodeEntryDataUrl(cached);
  }

  if (source.srcUrl) {
    const analyzed = await analyzeImageUrl(source.srcUrl);
    if (analyzed.needsDomRasterize) {
      throw new Error('NEEDS_DOM_RASTERIZE');
    }
    const entry = getByToken(analyzed.imageToken);
    if (entry) {
      return encodeEntryDataUrl(entry);
    }
  }

  if (source.dataUrl) {
    return source.dataUrl;
  }

  throw new Error('缺少可用图像源');
}

export async function fetchImagePayload(
  url: string,
): Promise<{ dataUrl: string; width?: number; height?: number }> {
  const cached = getByUrl(url);
  if (cached) {
    const dataUrl = await encodeEntryDataUrl(cached);
    return {
      dataUrl,
      width: cached.width,
      height: cached.height,
    };
  }

  const blob = await fetchImageBlob(url);
  const normalizedMime = normalizeImageMime(blob.type, url);

  let bmp: ImageBitmap | null = null;
  try {
    bmp = await createImageBitmap(blob);
  } catch {
    bmp = null;
  }

  if (!bmp) {
    const mime = normalizedMime || 'image/svg+xml';
    return { dataUrl: `data:${mime};base64,${await blobToBase64(blob)}` };
  }

  try {
    const origWidth = bmp.width;
    const origHeight = bmp.height;
    if (!origWidth || !origHeight) throw new Error('无法读取图像尺寸');
    const dataUrl = await encodeBitmapForUpstream(
      bmp,
      blob,
      normalizedMime,
      origWidth,
      origHeight,
    );
    return {
      dataUrl,
      width: origWidth,
      height: origHeight,
    };
  } finally {
    bmp.close();
  }
}
