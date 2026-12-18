import type { PaletteColor, PhysicsResult } from './types';

const DOWNSAMPLE_EDGE = 100;
const K = 5;
const KMEANS_ITERS = 10;
const HIST_BINS = 32768;
const LUM_BUCKETS = 766;
const ALPHA_OPAQUE_THRESHOLD = 16;
const ALPHA_TRANSPARENT_THRESHOLD = 250;

const binCounts = new Uint32Array(HIST_BINS);
const binSumR = new Uint32Array(HIST_BINS);
const binSumG = new Uint32Array(HIST_BINS);
const binSumB = new Uint32Array(HIST_BINS);
const activeBins = new Uint16Array(HIST_BINS);

const activeR = new Float32Array(HIST_BINS);
const activeG = new Float32Array(HIST_BINS);
const activeB = new Float32Array(HIST_BINS);
const activeW = new Uint32Array(HIST_BINS);
const activeSR = new Float32Array(HIST_BINS);
const activeSG = new Float32Array(HIST_BINS);
const activeSB = new Float32Array(HIST_BINS);
const activeLum = new Uint16Array(HIST_BINS);
const activeAssign = new Int8Array(HIST_BINS);

const lumBuckets = new Uint16Array(LUM_BUCKETS);
const sortedIdx = new Uint16Array(HIST_BINS);

const centerR = new Float64Array(K);
const centerG = new Float64Array(K);
const centerB = new Float64Array(K);
const sumClusterR = new Float64Array(K);
const sumClusterG = new Float64Array(K);
const sumClusterB = new Float64Array(K);
const clusterCounts = new Uint32Array(K);

function gcd(a: number, b: number): number {
  let x = Math.round(Math.abs(a));
  let y = Math.round(Math.abs(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

export function rgbToHex(r: number, g: number, b: number): string {
  const h = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`.toUpperCase();
}

export function simplifyRatio(w: number, h: number): string {
  if (!w || !h) return '?';
  const g = gcd(w, h);
  const a = w / g;
  const b = h / g;
  if (a > 40 || b > 40) return `${(w / h).toFixed(2)}:1`;
  return `${a}:${b}`;
}

const STANDARD: Array<[string, number]> = [
  ['1:1', 1],
  ['4:3', 4 / 3],
  ['3:4', 3 / 4],
  ['16:9', 16 / 9],
  ['9:16', 9 / 16],
  ['3:2', 1.5],
  ['2:3', 2 / 3],
  ['5:4', 1.25],
  ['4:5', 0.8],
  ['21:9', 21 / 9],
  ['2:1', 2],
  ['1:2', 0.5],
  ['5:3', 5 / 3],
  ['3:5', 0.6],
];

export function closestStandardRatio(w: number, h: number): string {
  if (!w || !h) return '--ar 1:1';
  const r = w / h;
  let best = STANDARD[0];
  let bestDist = Infinity;
  for (const s of STANDARD) {
    const d = Math.abs(Math.log(r / s[1]));
    if (d < bestDist) {
      bestDist = d;
      best = s;
    }
  }
  return `--ar ${best[0]}`;
}

interface ScanStats {
  activeCount: number;
  pixelCount: number;
  transparentCount: number;
  shadows: number;
  midtones: number;
  highlights: number;
  sumY: number;
  sumY2: number;
}

export interface RgbaInspection {
  physics: PhysicsResult;
  hasTransparency: boolean;
  transparentPixels: number;
  opaquePixels: number;
}

function scanRgba(rgba: Uint8ClampedArray, minAlpha: number): ScanStats {
  let activeCount = 0;
  let pixelCount = 0;
  let transparentCount = 0;
  let shadows = 0;
  let highlights = 0;
  let sumY = 0;
  let sumY2 = 0;
  const len = rgba.length & ~3;

  for (let i = 0; i < len; i += 4) {
    const a = rgba[i + 3];
    if (a < ALPHA_TRANSPARENT_THRESHOLD) transparentCount++;
    if (a < minAlpha) continue;

    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];

    pixelCount++;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sumY += y;
    sumY2 += y * y;
    if (y < 64) shadows++;
    else if (y > 191) highlights++;

    const bin = ((r & 0xf8) << 7) | ((g & 0xf8) << 2) | (b >> 3);
    const prev = binCounts[bin];
    if (prev === 0) {
      activeBins[activeCount++] = bin;
      binCounts[bin] = 1;
      binSumR[bin] = r;
      binSumG[bin] = g;
      binSumB[bin] = b;
    } else {
      binCounts[bin] = prev + 1;
      binSumR[bin] += r;
      binSumG[bin] += g;
      binSumB[bin] += b;
    }
  }

  return {
    activeCount,
    pixelCount,
    transparentCount,
    shadows,
    midtones: pixelCount - shadows - highlights,
    highlights,
    sumY,
    sumY2,
  };
}

function runWeightedKmeans(activeCount: number, pixelCount: number): number {
  lumBuckets.fill(0);
  for (let i = 0; i < activeCount; i++) {
    const bin = activeBins[i];
    const w = binCounts[bin];
    binCounts[bin] = 0;
    const sr = binSumR[bin];
    const sg = binSumG[bin];
    const sb = binSumB[bin];
    const inv = 1 / w;
    const r = sr * inv;
    const g = sg * inv;
    const b = sb * inv;
    activeR[i] = r;
    activeG[i] = g;
    activeB[i] = b;
    activeW[i] = w;
    activeSR[i] = sr;
    activeSG[i] = sg;
    activeSB[i] = sb;
    activeAssign[i] = -1;
    const bucket = (r + g + b + 0.5) | 0;
    activeLum[i] = bucket;
    lumBuckets[bucket]++;
  }

  let acc = 0;
  for (let b = 0; b < LUM_BUCKETS; b++) {
    const c = lumBuckets[b];
    lumBuckets[b] = acc;
    acc += c;
  }
  for (let i = 0; i < activeCount; i++) {
    sortedIdx[lumBuckets[activeLum[i]]++] = i;
  }

  const k = Math.max(1, Math.min(K, activeCount));
  let cumWeight = 0;
  let cIdx = 0;
  let lastPicked = -1;
  let target = Math.floor((0.5 * pixelCount) / k);
  for (let j = 0; j < activeCount && cIdx < k; j++) {
    const idx = sortedIdx[j];
    cumWeight += activeW[idx];
    while (cIdx < k && cumWeight > target) {
      const maxPick = activeCount - (k - cIdx);
      const pickPos = Math.min(maxPick, Math.max(j, lastPicked + 1));
      lastPicked = pickPos;
      const pickIdx = sortedIdx[pickPos];
      centerR[cIdx] = activeR[pickIdx];
      centerG[cIdx] = activeG[pickIdx];
      centerB[cIdx] = activeB[pickIdx];
      cIdx++;
      if (cIdx < k) target = Math.floor(((cIdx + 0.5) * pixelCount) / k);
    }
  }

  if (k === 5) {
    let c0r = centerR[0];
    let c0g = centerG[0];
    let c0b = centerB[0];
    let c1r = centerR[1];
    let c1g = centerG[1];
    let c1b = centerB[1];
    let c2r = centerR[2];
    let c2g = centerG[2];
    let c2b = centerB[2];
    let c3r = centerR[3];
    let c3g = centerG[3];
    let c3b = centerB[3];
    let c4r = centerR[4];
    let c4g = centerG[4];
    let c4b = centerB[4];

    for (let it = 0; it < KMEANS_ITERS; it++) {
      let changed = false;
      clusterCounts.fill(0, 0, 5);
      sumClusterR.fill(0, 0, 5);
      sumClusterG.fill(0, 0, 5);
      sumClusterB.fill(0, 0, 5);

      for (let i = 0; i < activeCount; i++) {
        const r = activeR[i];
        const g = activeG[i];
        const b = activeB[i];
        let dr = r - c0r;
        let dg = g - c0g;
        let db = b - c0b;
        let bestD = dr * dr + dg * dg + db * db;
        let bestC = 0;

        dr = r - c1r;
        dg = g - c1g;
        db = b - c1b;
        let d = dr * dr + dg * dg + db * db;
        if (d < bestD) {
          bestD = d;
          bestC = 1;
        }

        dr = r - c2r;
        dg = g - c2g;
        db = b - c2b;
        d = dr * dr + dg * dg + db * db;
        if (d < bestD) {
          bestD = d;
          bestC = 2;
        }

        dr = r - c3r;
        dg = g - c3g;
        db = b - c3b;
        d = dr * dr + dg * dg + db * db;
        if (d < bestD) {
          bestD = d;
          bestC = 3;
        }

        dr = r - c4r;
        dg = g - c4g;
        db = b - c4b;
        d = dr * dr + dg * dg + db * db;
        if (d < bestD) {
          bestC = 4;
        }

        if (activeAssign[i] !== bestC) {
          activeAssign[i] = bestC;
          changed = true;
        }
        clusterCounts[bestC] += activeW[i];
        sumClusterR[bestC] += activeSR[i];
        sumClusterG[bestC] += activeSG[i];
        sumClusterB[bestC] += activeSB[i];
      }

      if (!changed) break;

      if (clusterCounts[0] > 0) {
        c0r = sumClusterR[0] / clusterCounts[0];
        c0g = sumClusterG[0] / clusterCounts[0];
        c0b = sumClusterB[0] / clusterCounts[0];
      }
      if (clusterCounts[1] > 0) {
        c1r = sumClusterR[1] / clusterCounts[1];
        c1g = sumClusterG[1] / clusterCounts[1];
        c1b = sumClusterB[1] / clusterCounts[1];
      }
      if (clusterCounts[2] > 0) {
        c2r = sumClusterR[2] / clusterCounts[2];
        c2g = sumClusterG[2] / clusterCounts[2];
        c2b = sumClusterB[2] / clusterCounts[2];
      }
      if (clusterCounts[3] > 0) {
        c3r = sumClusterR[3] / clusterCounts[3];
        c3g = sumClusterG[3] / clusterCounts[3];
        c3b = sumClusterB[3] / clusterCounts[3];
      }
      if (clusterCounts[4] > 0) {
        c4r = sumClusterR[4] / clusterCounts[4];
        c4g = sumClusterG[4] / clusterCounts[4];
        c4b = sumClusterB[4] / clusterCounts[4];
      }
    }

    centerR[0] = c0r;
    centerG[0] = c0g;
    centerB[0] = c0b;
    centerR[1] = c1r;
    centerG[1] = c1g;
    centerB[1] = c1b;
    centerR[2] = c2r;
    centerG[2] = c2g;
    centerB[2] = c2b;
    centerR[3] = c3r;
    centerG[3] = c3g;
    centerB[3] = c3b;
    centerR[4] = c4r;
    centerG[4] = c4g;
    centerB[4] = c4b;
    return k;
  }

  for (let it = 0; it < KMEANS_ITERS; it++) {
    let changed = false;
    clusterCounts.fill(0, 0, k);
    sumClusterR.fill(0, 0, k);
    sumClusterG.fill(0, 0, k);
    sumClusterB.fill(0, 0, k);

    for (let i = 0; i < activeCount; i++) {
      const r = activeR[i];
      const g = activeG[i];
      const b = activeB[i];
      let bestD = Infinity;
      let bestC = 0;
      for (let c = 0; c < k; c++) {
        const dr = r - centerR[c];
        const dg = g - centerG[c];
        const db = b - centerB[c];
        const d = dr * dr + dg * dg + db * db;
        if (d < bestD) {
          bestD = d;
          bestC = c;
        }
      }
      if (activeAssign[i] !== bestC) {
        activeAssign[i] = bestC;
        changed = true;
      }
      clusterCounts[bestC] += activeW[i];
      sumClusterR[bestC] += activeSR[i];
      sumClusterG[bestC] += activeSG[i];
      sumClusterB[bestC] += activeSB[i];
    }

    if (!changed) break;

    for (let c = 0; c < k; c++) {
      const cnt = clusterCounts[c];
      if (cnt > 0) {
        centerR[c] = sumClusterR[c] / cnt;
        centerG[c] = sumClusterG[c] / cnt;
        centerB[c] = sumClusterB[c] / cnt;
      }
    }
  }

  return k;
}

export function inspectRgbaPhysics(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): RgbaInspection {
  const len = rgba.length & ~3;
  let scan = scanRgba(rgba, ALPHA_OPAQUE_THRESHOLD);
  const transparentPixels = scan.transparentCount;
  const opaquePixels = scan.pixelCount;
  if (scan.pixelCount === 0 && len >= 4) {
    scan = scanRgba(rgba, 0);
  }

  const { activeCount, pixelCount, shadows, midtones, highlights, sumY, sumY2 } = scan;
  const n = pixelCount || 1;
  const mean = sumY / n;
  const variance = pixelCount > 0 ? Math.max(0, sumY2 / n - mean * mean) : 0;
  const stdDev = Math.sqrt(variance);

  const palette: PaletteColor[] = [];
  if (activeCount > 0 && pixelCount > 0) {
    const k = runWeightedKmeans(activeCount, pixelCount);
    const clusters: Array<{ r: number; g: number; b: number; count: number }> = [];
    for (let c = 0; c < k; c++) {
      const count = clusterCounts[c];
      if (count > 0) {
        clusters.push({ r: centerR[c], g: centerG[c], b: centerB[c], count });
      }
    }
    clusters.sort((a, b) => b.count - a.count);
    for (const c of clusters) {
      palette.push({
        hex: rgbToHex(c.r, c.g, c.b),
        percentage: Math.round((c.count / n) * 1000) / 10,
        rgb: [Math.round(c.r), Math.round(c.g), Math.round(c.b)],
      });
    }
  }

  const pct = (v: number) => Math.round((v / n) * 1000) / 10;
  const pShadows = pct(shadows);
  const pHighlights = pct(highlights);
  let tag: string;
  if (pHighlights >= 55 && pShadows <= 20) tag = 'High-Key Bright 高调明亮';
  else if (pShadows >= 55 && pHighlights <= 20) tag = 'Low-Key Dark 低调暗黑';
  else if (stdDev >= 48 && pShadows >= 15 && pHighlights >= 8) {
    tag = 'High Contrast Chiaroscuro 高反差明暗对照';
  } else {
    tag = 'Balanced Flat 均衡平调';
  }

  return {
    physics: {
      width,
      height,
      aspectRatio: simplifyRatio(width, height),
      closestStandardRatio: closestStandardRatio(width, height),
      palette,
      luminance: {
        shadows: pShadows,
        midtones: pct(midtones),
        highlights: pHighlights,
        mean: Math.round(mean * 10) / 10,
        stdDev: Math.round(stdDev * 10) / 10,
        tag,
      },
    },
    hasTransparency: transparentPixels > 0,
    transparentPixels,
    opaquePixels,
  };
}

export function analyzeRgbaPhysics(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): PhysicsResult {
  return inspectRgbaPhysics(rgba, width, height).physics;
}

export function analyzeImageDataPhysics(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): PhysicsResult {
  return inspectRgbaPhysics(rgba, width, height).physics;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图像解码失败（Image decode failed）'));
    img.src = src;
  });
}

function drawDownscaled(
  img: HTMLImageElement,
  edge: number,
  fallbackW = 1,
  fallbackH = 1,
): Uint8ClampedArray {
  const srcW = img.naturalWidth || fallbackW;
  const srcH = img.naturalHeight || fallbackH;
  const scale = Math.min(1, edge / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D 上下文不可用');
  ctx.drawImage(img, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h).data;
}

export function analyzeLoadedImage(
  img: HTMLImageElement,
  origWidth?: number,
  origHeight?: number,
): PhysicsResult {
  const width = origWidth || img.naturalWidth;
  const height = origHeight || img.naturalHeight;
  const data = drawDownscaled(img, DOWNSAMPLE_EDGE, width || 1, height || 1);
  return analyzeRgbaPhysics(data, width, height);
}

function renderScaledDataUrl(
  img: HTMLImageElement,
  maxEdge: number,
  mimeType: 'image/jpeg' | 'image/png',
  quality?: number,
  fallbackW = 1,
  fallbackH = 1,
): string {
  const srcW = img.naturalWidth || fallbackW;
  const srcH = img.naturalHeight || fallbackH;
  const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D 上下文不可用');
  ctx.drawImage(img, 0, 0, w, h);
  return mimeType === 'image/png'
    ? canvas.toDataURL('image/png')
    : canvas.toDataURL('image/jpeg', quality ?? 0.82);
}

export function extractPhysicsAndThumbnailFromElement(
  img: HTMLImageElement,
  maxThumbEdge = 256,
): { physics: PhysicsResult; thumbnail: string } {
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  if (!img.complete || !width || !height) {
    throw new Error('图像尚未加载完成');
  }
  const data = drawDownscaled(img, DOWNSAMPLE_EDGE, width, height);
  const physics = analyzeRgbaPhysics(data, width, height);
  const thumbnail = renderScaledDataUrl(img, maxThumbEdge, 'image/jpeg', 0.82, width, height);
  return { physics, thumbnail };
}

export async function analyzeImageAndThumbnail(
  dataUrl: string,
  origWidth?: number,
  origHeight?: number,
  maxThumbEdge = 256,
): Promise<{ physics: PhysicsResult; thumbnail: string; rasterDataUrl: string }> {
  const img = await loadImage(dataUrl);
  const physics = analyzeLoadedImage(img, origWidth, origHeight);
  const thumbnail = renderScaledDataUrl(
    img,
    maxThumbEdge,
    'image/jpeg',
    0.82,
    physics.width || 1,
    physics.height || 1,
  );
  const isSupportedRaster = /^data:image\/(jpeg|jpg|png|webp|gif);base64,/i.test(dataUrl);
  const rasterDataUrl = isSupportedRaster
    ? dataUrl
    : renderScaledDataUrl(img, 1024, 'image/png', undefined, physics.width || 1, physics.height || 1);
  return { physics, thumbnail, rasterDataUrl };
}
