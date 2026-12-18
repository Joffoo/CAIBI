/**
 * Content-hash compile cache (Ticket 09).
 *
 * Cache key = SHA-256(standardized image bytes) | vision model | prompt-spec hash,
 * persisted in the extension-origin IndexedDB (`compile_cache` store, DB v4).
 * Same image bytes re-compiled under the same model and prompt-spec version are
 * served instantly from cache without any external LLM request; switching the
 * model or upgrading the prompt spec automatically isolates new keys.
 */
import type { CompiledResult } from '../utils/types';
import { dbGetCompileCache, dbPutCompileCache } from './db';
import { SINGLE_STEP_VISUAL_SYSTEM_PROMPT } from './promptSpec';

let specHashPromise: Promise<string> | null = null;

/** Stable SHA-256 hex of the active single-step system prompt (memoized). */
export function getPromptSpecHash(): Promise<string> {
  if (!specHashPromise) {
    specHashPromise = sha256Hex(new TextEncoder().encode(SINGLE_STEP_VISUAL_SYSTEM_PROMPT));
  }
  return specHashPromise;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Hash the raw bytes behind a base64 data URL; null when hashing is unavailable. */
export async function sha256HexOfDataUrl(dataUrl: string): Promise<string | null> {
  try {
    const m = dataUrl.match(/^data:([^;]+);base64,(.*)$/s);
    if (!m) return null;
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return await sha256Hex(bytes);
  } catch {
    return null;
  }
}

async function buildCompileCacheKey(dataUrl: string, model: string): Promise<string | null> {
  const imgHash = await sha256HexOfDataUrl(dataUrl);
  if (!imgHash) return null;
  const specHash = await getPromptSpecHash().catch(() => '');
  return `${imgHash}|${model}|${specHash}`;
}

/** Cached compile result for these exact image bytes + model + prompt spec, if any. */
export async function lookupCompileCache(
  dataUrl: string,
  model: string,
): Promise<CompiledResult | null> {
  try {
    const key = await buildCompileCacheKey(dataUrl, model);
    if (!key) return null;
    const entry = await dbGetCompileCache(key);
    return entry?.result ?? null;
  } catch {
    return null;
  }
}

/** Persist a fresh compile result under its content-hash key (best effort). */
export async function storeCompileCache(
  dataUrl: string,
  model: string,
  result: CompiledResult,
): Promise<void> {
  try {
    const key = await buildCompileCacheKey(dataUrl, model);
    if (!key) return;
    const specHash = await getPromptSpecHash().catch(() => '');
    await dbPutCompileCache({ key, result, model, specHash, createdAt: Date.now() });
  } catch {
    /* cache write is best-effort */
  }
}
