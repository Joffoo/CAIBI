import { openDB, type IDBPDatabase } from 'idb';
import type { CharacterAsset, CompiledResult, GeneratedImage, HistoryRecord } from '../utils/types';
import { blobToBase64 } from '../utils/base64';

const DB_NAME = 'vrc-history';
const STORE = 'records';
const ASSET_STORE = 'assets';
const BLOB_STORE = 'blobs';
const CACHE_STORE = 'compile_cache';
const VERSION = 4;
const MAX_RECORDS = 500;
const MAX_ASSETS = 200;
const MAX_GENERATED_PER_RECORD = 20;
const THUMB_MAX_EDGE = 160;
const INLINE_THUMB_MAX_CHARS = 24_000;

export interface RecordsPageQuery {
  offset?: number;
  limit?: number;
  keyword?: string;
  family?: string;
}

export interface RecordsPageResult {
  items: HistoryRecord[];
  total: number;
  filteredTotal: number;
  generatedTotal: number;
  hasMore: boolean;
}

export interface GeneratedPageItem {
  record: HistoryRecord;
  image: GeneratedImage;
}

export interface GeneratedPageResult {
  items: GeneratedPageItem[];
  total: number;
  hasMore: boolean;
}

interface StoredBlobEntry {
  id: string;
  blob: Blob;
  mime: string;
  createdAt: number;
}

let dbPromise: Promise<IDBPDatabase> | null = null;

function isExtensionOrigin(): boolean {
  if (typeof document === 'undefined') return true;
  return typeof location !== 'undefined' && location.protocol === 'chrome-extension:';
}

function dataUrlToBlobSync(dataUrl: string): { blob: Blob; mime: string } {
  const m = dataUrl.match(/^data:([^;]+);base64,(.*)$/s);
  if (!m) {
    return { blob: new Blob([], { type: 'application/octet-stream' }), mime: 'application/octet-stream' };
  }
  const mime = m[1];
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { blob: new Blob([bytes], { type: mime }), mime };
}

async function makeThumbDataUrl(blob: Blob, fallbackDataUrl: string): Promise<string> {
  if (fallbackDataUrl.length <= INLINE_THUMB_MAX_CHARS) return fallbackDataUrl;
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
    return '';
  }
  let bmp: ImageBitmap | null = null;
  try {
    bmp = await createImageBitmap(blob);
    const w0 = bmp.width;
    const h0 = bmp.height;
    if (!w0 || !h0) return '';
    const scale = Math.min(1, THUMB_MAX_EDGE / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * scale));
    const h = Math.max(1, Math.round(h0 * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    ctx.drawImage(bmp, 0, 0, w, h);
    const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.78 });
    return `data:image/jpeg;base64,${await blobToBase64(out)}`;
  } catch {
    return '';
  } finally {
    bmp?.close();
  }
}

export function buildRecordSearchText(r: HistoryRecord): string {
  const rawResult = r.result as unknown as Record<string, unknown> | null;
  const legacyTax =
    rawResult?.taxonomy && typeof rawResult.taxonomy === 'object'
      ? (rawResult.taxonomy as Record<string, unknown>)
      : null;
  const legacyComp =
    rawResult?.compiled_prompts && typeof rawResult.compiled_prompts === 'object'
      ? (rawResult.compiled_prompts as Record<string, unknown>)
      : null;
  const parts: unknown[] = [
    r.pageTitle,
    r.srcUrl,
    r.result?.category,
    ...(r.result?.tags ?? []),
    r.result?.short_prompt,
    ...Object.values(r.result?.json_prompt ?? {}),
    legacyTax?.category,
    ...(Array.isArray(legacyTax?.core_dna_tags) ? legacyTax.core_dna_tags : []),
    legacyComp?.natural_language_zh,
  ];
  return parts.filter((x) => typeof x === 'string' && x.length > 0).join('\n').toLowerCase();
}

export function computeRecordColorFamily(r: HistoryRecord): string {
  return classifyColorFamily(r.physics?.palette?.[0]?.hex ?? '#000000');
}

function enrichRecordMeta(r: HistoryRecord): HistoryRecord {
  return {
    ...r,
    colorFamily: r.colorFamily || computeRecordColorFamily(r),
    searchText: r.searchText ?? buildRecordSearchText(r),
  };
}

function db(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, VERSION, {
      async upgrade(d, oldVersion, _newVersion, tx) {
        if (!d.objectStoreNames.contains(STORE)) {
          const store = d.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt');
        }
        if (!d.objectStoreNames.contains(ASSET_STORE)) {
          const aStore = d.createObjectStore(ASSET_STORE, { keyPath: 'id' });
          aStore.createIndex('createdAt', 'createdAt');
          aStore.createIndex('sortOrder', 'sortOrder');
        } else {
          const aStore = tx.objectStore(ASSET_STORE);
          if (!aStore.indexNames.contains('sortOrder')) {
            aStore.createIndex('sortOrder', 'sortOrder');
          }
        }
        if (!d.objectStoreNames.contains(BLOB_STORE)) {
          d.createObjectStore(BLOB_STORE, { keyPath: 'id' });
        }
        if (!d.objectStoreNames.contains(CACHE_STORE)) {
          const cStore = d.createObjectStore(CACHE_STORE, { keyPath: 'key' });
          cStore.createIndex('createdAt', 'createdAt');
        }

        if (oldVersion > 0 && oldVersion < 3) {
          const recStore = tx.objectStore(STORE);
          const assetStore = tx.objectStore(ASSET_STORE);
          const blobStore = tx.objectStore(BLOB_STORE);

          const oldRecords = (await recStore.getAll()) as HistoryRecord[];
          for (const rec of oldRecords) {
            const migratedGens: GeneratedImage[] = [];
            for (const g of rec.generatedImages ?? []) {
              if (g.dataUrl && !g.blobId) {
                const { blob, mime } = dataUrlToBlobSync(g.dataUrl);
                const blobId = `gen-${g.id || uuid()}`;
                await blobStore.put({
                  id: blobId,
                  blob,
                  mime,
                  createdAt: g.createdAt || rec.createdAt,
                } satisfies StoredBlobEntry);
                migratedGens.push({
                  ...g,
                  blobId,
                  thumbnail:
                    g.thumbnail || (g.dataUrl.length <= INLINE_THUMB_MAX_CHARS ? g.dataUrl : ''),
                  dataUrl: '',
                });
              } else {
                migratedGens.push(g);
              }
            }
            const nextRec: HistoryRecord = enrichRecordMeta({
              ...rec,
              generatedImages: migratedGens.length > 0 ? migratedGens : rec.generatedImages,
            });
            await recStore.put(nextRec);
          }

          const oldAssets = (await assetStore.getAll()) as CharacterAsset[];
          oldAssets.sort((a, b) => {
            const ao = typeof a.sortOrder === 'number' ? a.sortOrder : Number.POSITIVE_INFINITY;
            const bo = typeof b.sortOrder === 'number' ? b.sortOrder : Number.POSITIVE_INFINITY;
            if (ao !== bo) return ao - bo;
            return b.createdAt - a.createdAt;
          });
          for (let i = 0; i < oldAssets.length; i++) {
            const a = oldAssets[i];
            const sortOrder = typeof a.sortOrder === 'number' ? a.sortOrder : i;
            if (a.dataUrl && !a.blobId) {
              const { blob, mime } = dataUrlToBlobSync(a.dataUrl);
              const blobId = `asset-${a.id || uuid()}`;
              await blobStore.put({
                id: blobId,
                blob,
                mime,
                createdAt: a.createdAt || Date.now(),
              } satisfies StoredBlobEntry);
              await assetStore.put({
                ...a,
                sortOrder,
                blobId,
                thumbnail:
                  a.thumbnail || (a.dataUrl.length <= INLINE_THUMB_MAX_CHARS ? a.dataUrl : ''),
                dataUrl: '',
              });
            } else if (a.sortOrder !== sortOrder) {
              await assetStore.put({ ...a, sortOrder });
            }
          }
        }
      },
    }).catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

export function uuid(): string {
  try {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  } catch {
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

async function prepareGeneratedImage(
  image: GeneratedImage,
): Promise<{ meta: GeneratedImage; blobEntry?: StoredBlobEntry }> {
  if (!image.dataUrl || image.blobId) {
    return { meta: image };
  }
  const { blob, mime } = dataUrlToBlobSync(image.dataUrl);
  const thumbnail = image.thumbnail || (await makeThumbDataUrl(blob, image.dataUrl));
  const blobId = `gen-${image.id || uuid()}`;
  return {
    meta: { ...image, blobId, thumbnail, dataUrl: '' },
    blobEntry: { id: blobId, blob, mime, createdAt: image.createdAt || Date.now() },
  };
}

async function prepareAsset(
  asset: CharacterAsset,
): Promise<{ meta: CharacterAsset; blobEntry?: StoredBlobEntry }> {
  if (!asset.dataUrl || asset.blobId) {
    return { meta: asset };
  }
  const { blob, mime } = dataUrlToBlobSync(asset.dataUrl);
  const thumbnail = asset.thumbnail || (await makeThumbDataUrl(blob, asset.dataUrl));
  const blobId = `asset-${asset.id || uuid()}`;
  return {
    meta: { ...asset, blobId, thumbnail, dataUrl: '' },
    blobEntry: { id: blobId, blob, mime, createdAt: asset.createdAt || Date.now() },
  };
}

export async function dbAddRecord(record: HistoryRecord): Promise<void> {
  try {
    const blobsToPut: StoredBlobEntry[] = [];
    const gens: GeneratedImage[] = [];
    for (const g of record.generatedImages ?? []) {
      const prep = await prepareGeneratedImage(g);
      gens.push(prep.meta);
      if (prep.blobEntry) blobsToPut.push(prep.blobEntry);
    }
    const toSave = enrichRecordMeta({
      ...record,
      generatedImages: record.generatedImages ? gens : undefined,
    });
    const d = await db();
    const tx = d.transaction([STORE, BLOB_STORE], 'readwrite');
    const store = tx.objectStore(STORE);
    const blobStore = tx.objectStore(BLOB_STORE);
    for (const b of blobsToPut) await blobStore.put(b);
    await store.put(toSave);
    const total = await store.count();
    if (total > MAX_RECORDS) {
      let excess = total - MAX_RECORDS;
      let cursor = await store.index('createdAt').openCursor();
      while (cursor && excess > 0) {
        const old = cursor.value as HistoryRecord;
        for (const g of old.generatedImages ?? []) {
          if (g.blobId) await blobStore.delete(g.blobId);
        }
        await cursor.delete();
        excess -= 1;
        cursor = await cursor.continue();
      }
    }
    await tx.done;
  } catch (e) {
    console.warn('[VRC] Failed to save history record', e);
  }
}

export async function dbListRecords(limit = 300): Promise<HistoryRecord[]> {
  try {
    const d = await db();
    const tx = d.transaction(STORE, 'readonly');
    const index = tx.objectStore(STORE).index('createdAt');
    const out: HistoryRecord[] = [];
    let cursor = await index.openCursor(null, 'prev');
    while (cursor && out.length < limit) {
      out.push(cursor.value as HistoryRecord);
      cursor = await cursor.continue();
    }
    await tx.done;
    return out;
  } catch (e) {
    console.warn('[VRC] Failed to list history records', e);
    return [];
  }
}

export async function dbListRecordsPage(query: RecordsPageQuery = {}): Promise<RecordsPageResult> {
  const offset = Math.max(0, query.offset ?? 0);
  const limit = Math.max(1, Math.min(100, query.limit ?? 25));
  const kw = (query.keyword ?? '').trim().toLowerCase();
  const family = (query.family ?? '').trim();

  try {
    const d = await db();
    const tx = d.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    const total = await store.count();
    const index = store.index('createdAt');
    const items: HistoryRecord[] = [];
    let filteredTotal = 0;
    let generatedTotal = 0;
    let cursor = await index.openCursor(null, 'prev');
    while (cursor) {
      const r = cursor.value as HistoryRecord;
      generatedTotal += r.generatedImages?.length ?? 0;
      const cf = r.colorFamily || computeRecordColorFamily(r);
      if (family && cf !== family) {
        cursor = await cursor.continue();
        continue;
      }
      if (kw) {
        const hay = r.searchText ?? buildRecordSearchText(r);
        if (!hay.includes(kw)) {
          cursor = await cursor.continue();
          continue;
        }
      }
      if (filteredTotal >= offset && items.length < limit) {
        items.push(r);
      }
      filteredTotal += 1;
      cursor = await cursor.continue();
    }
    await tx.done;
    return {
      items,
      total,
      filteredTotal,
      generatedTotal,
      hasMore: offset + items.length < filteredTotal,
    };
  } catch (e) {
    console.warn('[VRC] Failed to page history records', e);
    return { items: [], total: 0, filteredTotal: 0, generatedTotal: 0, hasMore: false };
  }
}

export async function dbListGeneratedPage(
  query: { offset?: number; limit?: number } = {},
): Promise<GeneratedPageResult> {
  const offset = Math.max(0, query.offset ?? 0);
  const limit = Math.max(1, Math.min(100, query.limit ?? 30));
  try {
    const d = await db();
    const tx = d.transaction(STORE, 'readonly');
    const all = (await tx.objectStore(STORE).getAll()) as HistoryRecord[];
    await tx.done;
    const flat: GeneratedPageItem[] = [];
    for (const r of all) {
      for (const image of r.generatedImages ?? []) {
        flat.push({ record: r, image });
      }
    }
    flat.sort((a, b) => b.image.createdAt - a.image.createdAt);
    const items = flat.slice(offset, offset + limit);
    return {
      items,
      total: flat.length,
      hasMore: offset + items.length < flat.length,
    };
  } catch (e) {
    console.warn('[VRC] Failed to page generated images', e);
    return { items: [], total: 0, hasMore: false };
  }
}

export async function dbDeleteRecord(id: string): Promise<void> {
  try {
    const d = await db();
    const tx = d.transaction([STORE, BLOB_STORE], 'readwrite');
    const store = tx.objectStore(STORE);
    const blobStore = tx.objectStore(BLOB_STORE);
    const existing = (await store.get(id)) as HistoryRecord | undefined;
    if (existing) {
      for (const g of existing.generatedImages ?? []) {
        if (g.blobId) await blobStore.delete(g.blobId);
      }
      await store.delete(id);
    }
    await tx.done;
  } catch (e) {
    console.warn('[VRC] Failed to delete history record', e);
  }
}

export async function dbClearRecords(): Promise<void> {
  try {
    const d = await db();
    const tx = d.transaction([STORE, BLOB_STORE], 'readwrite');
    const store = tx.objectStore(STORE);
    const blobStore = tx.objectStore(BLOB_STORE);
    let cursor = await store.openCursor();
    while (cursor) {
      const rec = cursor.value as HistoryRecord;
      for (const g of rec.generatedImages ?? []) {
        if (g.blobId) await blobStore.delete(g.blobId);
      }
      cursor = await cursor.continue();
    }
    await store.clear();
    await tx.done;
  } catch (e) {
    console.warn('[VRC] Failed to clear history records', e);
  }
}

export async function dbAppendGeneratedImage(
  recordId: string,
  image: GeneratedImage,
): Promise<HistoryRecord | null> {
  try {
    const prep = await prepareGeneratedImage(image);
    const d = await db();
    const tx = d.transaction([STORE, BLOB_STORE], 'readwrite');
    const store = tx.objectStore(STORE);
    const blobStore = tx.objectStore(BLOB_STORE);
    const existing = (await store.get(recordId)) as HistoryRecord | undefined;
    if (!existing) {
      await tx.done;
      return null;
    }
    if (prep.blobEntry) await blobStore.put(prep.blobEntry);
    const prev = (existing.generatedImages ?? []).filter((g) => g.id !== image.id);
    const combined = [prep.meta, ...prev];
    const kept = combined.slice(0, MAX_GENERATED_PER_RECORD);
    const dropped = combined.slice(MAX_GENERATED_PER_RECORD);
    for (const g of dropped) {
      if (g.blobId) await blobStore.delete(g.blobId);
    }
    const updated: HistoryRecord = {
      ...existing,
      generatedImages: kept,
    };
    await store.put(updated);
    await tx.done;
    return updated;
  } catch (e) {
    console.warn('[VRC] Failed to append generated image', e);
    return null;
  }
}

export async function dbDeleteGeneratedImage(
  recordId: string,
  imageId: string,
): Promise<HistoryRecord | null> {
  try {
    const d = await db();
    const tx = d.transaction([STORE, BLOB_STORE], 'readwrite');
    const store = tx.objectStore(STORE);
    const blobStore = tx.objectStore(BLOB_STORE);
    const existing = (await store.get(recordId)) as HistoryRecord | undefined;
    if (!existing) {
      await tx.done;
      return null;
    }
    const target = (existing.generatedImages ?? []).find((g) => g.id === imageId);
    if (target?.blobId) await blobStore.delete(target.blobId);
    const updated: HistoryRecord = {
      ...existing,
      generatedImages: (existing.generatedImages ?? []).filter((g) => g.id !== imageId),
    };
    await store.put(updated);
    await tx.done;
    return updated;
  } catch (e) {
    console.warn('[VRC] Failed to delete generated image', e);
    return null;
  }
}

export async function dbAddAsset(asset: CharacterAsset): Promise<void> {
  try {
    const prep = await prepareAsset(asset);
    const d = await db();
    const tx = d.transaction([ASSET_STORE, BLOB_STORE], 'readwrite');
    const store = tx.objectStore(ASSET_STORE);
    const blobStore = tx.objectStore(BLOB_STORE);
    if (prep.blobEntry) await blobStore.put(prep.blobEntry);

    let sortOrder = prep.meta.sortOrder;
    if (typeof sortOrder !== 'number') {
      const firstCursor = await store.index('sortOrder').openCursor(null, 'next');
      const minOrder =
        firstCursor && typeof (firstCursor.value as CharacterAsset).sortOrder === 'number'
          ? ((firstCursor.value as CharacterAsset).sortOrder as number)
          : 0;
      sortOrder = Math.min(0, minOrder) - 1;
    }
    await store.put({ ...prep.meta, sortOrder });

    const total = await store.count();
    if (total > MAX_ASSETS) {
      let excess = total - MAX_ASSETS;
      let cursor = await store.index('createdAt').openCursor();
      while (cursor && excess > 0) {
        const old = cursor.value as CharacterAsset;
        if (old.blobId) await blobStore.delete(old.blobId);
        await cursor.delete();
        excess -= 1;
        cursor = await cursor.continue();
      }
    }
    await tx.done;
  } catch (e) {
    console.warn('[VRC] Failed to save character asset', e);
  }
}

export async function dbListAssets(limit = 100): Promise<CharacterAsset[]> {
  try {
    const d = await db();
    const tx = d.transaction(ASSET_STORE, 'readonly');
    const store = tx.objectStore(ASSET_STORE);
    const rows: CharacterAsset[] = [];
    if (store.indexNames.contains('sortOrder')) {
      let cursor = await store.index('sortOrder').openCursor(null, 'next');
      while (cursor && rows.length < limit) {
        rows.push(cursor.value as CharacterAsset);
        cursor = await cursor.continue();
      }
    } else {
      let cursor = await store.index('createdAt').openCursor(null, 'prev');
      while (cursor && rows.length < limit) {
        rows.push(cursor.value as CharacterAsset);
        cursor = await cursor.continue();
      }
    }
    await tx.done;
    return rows;
  } catch (e) {
    console.warn('[VRC] Failed to list character assets', e);
    return [];
  }
}

export async function dbUpdateAsset(
  id: string,
  patch: Partial<Pick<CharacterAsset, 'name' | 'starred' | 'sortOrder'>>,
): Promise<void> {
  try {
    const d = await db();
    const tx = d.transaction(ASSET_STORE, 'readwrite');
    const store = tx.objectStore(ASSET_STORE);
    const existing = (await store.get(id)) as CharacterAsset | undefined;
    if (existing) {
      await store.put({ ...existing, ...patch });
    }
    await tx.done;
  } catch (e) {
    console.warn('[VRC] Failed to update character asset', e);
  }
}

export async function dbReorderAssets(orderedIds: string[]): Promise<void> {
  try {
    const d = await db();
    const tx = d.transaction(ASSET_STORE, 'readwrite');
    const store = tx.objectStore(ASSET_STORE);
    for (let i = 0; i < orderedIds.length; i++) {
      const existing = (await store.get(orderedIds[i])) as CharacterAsset | undefined;
      if (existing) {
        await store.put({ ...existing, sortOrder: i });
      }
    }
    await tx.done;
  } catch (e) {
    console.warn('[VRC] Failed to reorder character assets', e);
  }
}

export async function dbDeleteAsset(id: string): Promise<void> {
  try {
    const d = await db();
    const tx = d.transaction([ASSET_STORE, BLOB_STORE], 'readwrite');
    const store = tx.objectStore(ASSET_STORE);
    const blobStore = tx.objectStore(BLOB_STORE);
    const existing = (await store.get(id)) as CharacterAsset | undefined;
    if (existing?.blobId) await blobStore.delete(existing.blobId);
    await store.delete(id);
    await tx.done;
  } catch (e) {
    console.warn('[VRC] Failed to delete character asset', e);
  }
}

export async function dbGetBlobDataUrl(blobId: string): Promise<string | null> {
  try {
    const d = await db();
    const entry = (await d.get(BLOB_STORE, blobId)) as StoredBlobEntry | undefined;
    if (!entry?.blob) return null;
    const mime = entry.mime || entry.blob.type || 'image/png';
    return `data:${mime};base64,${await blobToBase64(entry.blob)}`;
  } catch (e) {
    console.warn('[VRC] Failed to read blob', e);
    return null;
  }
}

export async function dbGetAssetDataUrl(assetId: string): Promise<string | null> {
  try {
    const d = await db();
    const asset = (await d.get(ASSET_STORE, assetId)) as CharacterAsset | undefined;
    if (!asset) return null;
    if (asset.dataUrl) return asset.dataUrl;
    if (asset.blobId) return dbGetBlobDataUrl(asset.blobId);
    return asset.thumbnail || null;
  } catch (e) {
    console.warn('[VRC] Failed to read asset dataUrl', e);
    return null;
  }
}

/** Content-hash compile-cache entry (Ticket 09). */
export interface CompileCacheEntry {
  key: string;
  result: CompiledResult;
  model: string;
  specHash: string;
  createdAt: number;
}

export async function dbGetCompileCache(key: string): Promise<CompileCacheEntry | null> {
  try {
    const d = await db();
    const entry = (await d.get(CACHE_STORE, key)) as CompileCacheEntry | undefined;
    return entry ?? null;
  } catch (e) {
    console.warn('[VRC] Failed to read compile cache', e);
    return null;
  }
}

export async function dbPutCompileCache(entry: CompileCacheEntry): Promise<void> {
  const d = await db();
  await d.put(CACHE_STORE, entry);
}

export async function dbExportAllMarkdown(): Promise<string> {
  const records = await dbListRecords(MAX_RECORDS);
  return records.map((r) => exportToObsidianMarkdown(r)).join('\n\n---\n\n');
}

async function viaBg<T>(
  msg: Record<string, unknown>,
  extract: (res: Record<string, unknown>) => T | undefined,
  fallback: () => Promise<T>,
): Promise<T> {
  if (isExtensionOrigin()) return fallback();
  try {
    const res = (await chrome.runtime.sendMessage(msg)) as Record<string, unknown> | undefined;
    if (res?.ok) {
      const val = extract(res);
      if (val !== undefined) return val;
    }
  } catch {
  }
  return fallback();
}

async function viaBgVoid(
  msg: Record<string, unknown>,
  fallback: () => Promise<void>,
): Promise<void> {
  if (isExtensionOrigin()) return fallback();
  try {
    const res = (await chrome.runtime.sendMessage(msg)) as { ok?: boolean } | undefined;
    if (res?.ok) return;
  } catch {
  }
  return fallback();
}

export function addRecord(record: HistoryRecord): Promise<void> {
  return viaBgVoid({ type: 'DB_ADD', record }, () => dbAddRecord(record));
}

export function listRecords(limit = 300): Promise<HistoryRecord[]> {
  return viaBg(
    { type: 'DB_LIST', limit },
    (r) => (Array.isArray(r.records) ? (r.records as HistoryRecord[]) : undefined),
    () => dbListRecords(limit),
  );
}

export function listRecordsPage(query: RecordsPageQuery = {}): Promise<RecordsPageResult> {
  return viaBg(
    { type: 'DB_PAGE', ...query },
    (r) => (r.page && typeof r.page === 'object' ? (r.page as RecordsPageResult) : undefined),
    () => dbListRecordsPage(query),
  );
}

export function listGeneratedPage(
  query: { offset?: number; limit?: number } = {},
): Promise<GeneratedPageResult> {
  return viaBg(
    { type: 'DB_GENERATED_PAGE', ...query },
    (r) => (r.page && typeof r.page === 'object' ? (r.page as GeneratedPageResult) : undefined),
    () => dbListGeneratedPage(query),
  );
}

export function getBlobDataUrl(blobId: string): Promise<string | null> {
  return viaBg(
    { type: 'DB_GET_BLOB', blobId },
    (r) => (r.dataUrl === null || typeof r.dataUrl === 'string' ? (r.dataUrl as string | null) : undefined),
    () => dbGetBlobDataUrl(blobId),
  );
}

export function exportAllMarkdown(): Promise<string> {
  return viaBg(
    { type: 'DB_EXPORT_ALL' },
    (r) => (typeof r.markdown === 'string' ? r.markdown : undefined),
    () => dbExportAllMarkdown(),
  );
}

export function deleteRecord(id: string): Promise<void> {
  return viaBgVoid({ type: 'DB_DELETE', id }, () => dbDeleteRecord(id));
}

export function clearRecords(): Promise<void> {
  return viaBgVoid({ type: 'DB_CLEAR' }, () => dbClearRecords());
}

export function appendGeneratedImage(
  recordId: string,
  image: GeneratedImage,
): Promise<HistoryRecord | null> {
  return viaBg(
    { type: 'DB_APPEND_GEN', recordId, image },
    (r) =>
      r.record === null
        ? null
        : r.record && typeof r.record === 'object'
          ? (r.record as HistoryRecord)
          : undefined,
    () => dbAppendGeneratedImage(recordId, image),
  );
}

export function deleteGeneratedImage(
  recordId: string,
  imageId: string,
): Promise<HistoryRecord | null> {
  return viaBg(
    { type: 'DB_DELETE_GEN', recordId, imageId },
    (r) =>
      r.record === null
        ? null
        : r.record && typeof r.record === 'object'
          ? (r.record as HistoryRecord)
          : undefined,
    () => dbDeleteGeneratedImage(recordId, imageId),
  );
}

export function addAsset(asset: CharacterAsset): Promise<void> {
  return viaBgVoid({ type: 'ASSET_ADD', asset }, () => dbAddAsset(asset));
}

export function listAssets(limit = 100): Promise<CharacterAsset[]> {
  return viaBg(
    { type: 'ASSET_LIST', limit },
    (r) => (Array.isArray(r.assets) ? (r.assets as CharacterAsset[]) : undefined),
    () => dbListAssets(limit),
  );
}

export function deleteAsset(id: string): Promise<void> {
  return viaBgVoid({ type: 'ASSET_DELETE', id }, () => dbDeleteAsset(id));
}

export function updateAsset(
  id: string,
  patch: Partial<Pick<CharacterAsset, 'name' | 'starred' | 'sortOrder'>>,
): Promise<void> {
  return viaBgVoid({ type: 'ASSET_UPDATE', id, patch }, () => dbUpdateAsset(id, patch));
}

export function reorderAssets(orderedIds: string[]): Promise<void> {
  return viaBgVoid({ type: 'ASSET_REORDER', orderedIds }, () => dbReorderAssets(orderedIds));
}

export function classifyColorFamily(hex: string): string {
  const m = hex.replace('#', '');
  if (m.length < 6) return '灰';
  const r = parseInt(m.slice(0, 2), 16) / 255;
  const g = parseInt(m.slice(2, 4), 16) / 255;
  const b = parseInt(m.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (l < 0.1) return '黑';
  if (l > 0.92) return '白';
  if (s < 0.12) return '灰';
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  if (h < 15 || h >= 345) return '红';
  if (h < 45) return l < 0.4 ? '棕' : '橙';
  if (h < 70) return '黄';
  if (h < 165) return '绿';
  if (h < 200) return '青';
  if (h < 260) return '蓝';
  if (h < 300) return '紫';
  return '粉';
}

export const COLOR_FAMILIES = ['红', '橙', '黄', '绿', '青', '蓝', '紫', '粉', '棕', '灰', '黑', '白'] as const;

const yml = (s: string): string => JSON.stringify(s ?? '');

export function exportToObsidianMarkdown(
  r: HistoryRecord,
  overrides?: { jsonText?: string; shortPrompt?: string },
): string {
  const d = new Date(r.createdAt);
  const cat = r.result?.category ?? '未知品类';
  const tags = r.result?.tags ?? [];
  const L: string[] = [];

  L.push('---');
  L.push(`title: ${yml(`视觉逆向 · ${cat}`)}`);
  L.push(`date: ${d.toISOString()}`);
  L.push(`source: ${yml(r.srcUrl)}`);
  L.push(`page: ${yml(r.pageUrl)}`);
  L.push(`category: ${yml(cat)}`);
  L.push(`aspect_ratio: ${yml(r.physics.aspectRatio)}`);
  L.push(`recommended_ar: ${yml(r.physics.closestStandardRatio)}`);
  L.push(`luminance: ${yml(r.physics.luminance.tag)}`);
  L.push(`palette: [${r.physics.palette.map((c) => yml(c.hex)).join(', ')}]`);
  L.push('tags:');
  L.push('  - visual-compiler');
  for (const t of tags) L.push(`  - ${yml(t)}`);
  L.push('---');
  L.push('');
  L.push(`# 视觉逆向 · ${cat}`);
  L.push('');
  L.push('> 提取时间：' + d.toLocaleString());
  L.push('');
  L.push('## 📐 物理事实（0-token 本地分析）');
  L.push('');
  L.push(`- 尺寸：**${r.physics.width} × ${r.physics.height}** px`);
  L.push(`- 宽高比：**${r.physics.aspectRatio}**（推荐 ${r.physics.closestStandardRatio}）`);
  L.push(
    `- 色板：${r.physics.palette.map((c) => `\`${c.hex}\` ${c.percentage}%`).join(' · ')}`,
  );
  L.push(
    `- 明度：Shadows ${r.physics.luminance.shadows}% / Midtones ${r.physics.luminance.midtones}% / Highlights ${r.physics.luminance.highlights}%，σ=${r.physics.luminance.stdDev}（${r.physics.luminance.tag}）`,
  );
  L.push('');

  if (r.result) {
    L.push('## ① 结构化 JSON 提示词');
    L.push('');
    L.push('```json');
    L.push(overrides?.jsonText ?? JSON.stringify(r.result.json_prompt, null, 2));
    L.push('```');
    L.push('');

    const shortText =
      overrides?.shortPrompt ??
      (r.result.short_prompt ||
        (r.result.short_template
          ? r.result.short_template.template.replace(
              /\{\{subject\}\}/g,
              r.result.short_template.default_subject || '',
            )
          : ''));
    if (shortText) {
      L.push('## ② 无损精简提示词');
      L.push('');
      L.push('```text');
      L.push(shortText);
      L.push('```');
      L.push('');
    }
  }
  return L.join('\n');
}
