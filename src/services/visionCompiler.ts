import type { CompiledResult, ExtensionSettings, PhysicsResult } from '../utils/types';
import { SINGLE_STEP_VISUAL_SYSTEM_PROMPT } from './promptSpec';
import {
  getVisionCapability,
  setVisionCapability,
  invalidateVisionCapability,
  INVALIDATING_STATUS,
} from './gatewayCapabilities';

/** Build the deterministic physics digest injected into the LLM user message. */
export function buildPhysicsDigest(p: PhysicsResult): string {
  return JSON.stringify({
    palette_hex: p.palette.map((c) => `${c.hex} (${c.percentage}%)`),
    luminance_profile: {
      shadows_pct: p.luminance.shadows,
      midtones_pct: p.luminance.midtones,
      highlights_pct: p.luminance.highlights,
      mean_y: p.luminance.mean,
      contrast_stddev: p.luminance.stdDev,
      tag: p.luminance.tag,
    },
  });
}

const FIRST_TOKEN_TIMEOUT_MS = 300_000;
const IDLE_CHUNK_TIMEOUT_MS = 120_000;
const MODELS_TIMEOUT_MS = 15_000;
const PROBE_INITIAL_DELAY_MS = 15_000;
const PROBE_INTERVAL_MS = 30_000;
const PROBE_TIMEOUT_MS = 8_000;
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
/** Minimum interval between throttled streaming progress pushes (~100ms budget). */
const PARTIAL_PUSH_INTERVAL_MS = 100;

export type StreamPhase = 'connecting' | 'thinking' | 'streaming';

/** Fields already closed (or currently streaming) in the LLM's JSON, extracted incrementally. */
export interface PartialCompileSnapshot {
  category?: string;
  tags?: string[];
  json_prompt?: Record<string, string>;
  short_prompt?: string;
}

export interface CompileProgress {
  phase: StreamPhase;
  chars: number;
  probe?: 'ok' | 'warn';
  partial?: PartialCompileSnapshot;
}

export interface CompileOptions {
  signal?: AbortSignal;
  onProgress?: (p: CompileProgress) => void;
}

function createIdleController(externalSignal?: AbortSignal) {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut: 'first' | 'idle' | null = null;
  let offlineAborted = false;
  let stage: 'first' | 'idle' = 'first';

  const onExternalAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const onOffline = () => {
    offlineAborted = true;
    ctrl.abort();
  };
  if (typeof globalThis !== 'undefined' && typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('offline', onOffline);
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    offlineAborted = true;
    ctrl.abort();
  }

  const arm = (phase: 'first' | 'idle') => {
    stage = phase;
    if (timer) clearTimeout(timer);
    const ms = phase === 'first' ? FIRST_TOKEN_TIMEOUT_MS : IDLE_CHUNK_TIMEOUT_MS;
    timer = setTimeout(() => {
      timedOut = phase;
      ctrl.abort();
    }, ms);
  };

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    externalSignal?.removeEventListener('abort', onExternalAbort);
    if (typeof globalThis !== 'undefined' && typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('offline', onOffline);
    }
  };

  const toError = (err: unknown): Error => {
    if (externalSignal?.aborted) return new Error('已取消编译');
    if (offlineAborted) return new Error('网络连接已断开（设备处于离线状态）');
    if (timedOut === 'first' || (stage === 'first' && timedOut)) {
      return new Error('首包响应超时（300 秒无响应）— 请检查网络/代理或切换更快的模型');
    }
    if (timedOut === 'idle') {
      return new Error('流式响应空闲超时（120 秒未收到新数据）— 模型输出中断，请重试');
    }
    return err instanceof Error ? err : new Error(String(err));
  };

  return { signal: ctrl.signal, arm, cleanup, toError };
}

async function consumeSse(
  res: Response,
  idle: ReturnType<typeof createIdleController>,
  onData: (payload: string) => void,
): Promise<void> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error('响应体不支持流式读取');
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let seenChunk = false;
  const processLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, '');
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    onData(payload);
  };
  try {
    while (true) {
      idle.arm(seenChunk ? 'idle' : 'first');
      const { done, value } = await reader.read();
      if (done) break;
      seenChunk = true;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split('\n')) processLine(line);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

const asStr = (v: unknown): string => (typeof v === 'string' ? v : '');
const asStrArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const asObj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function hasAspectRatio(text: string, ratioText: string, arFlag: string): boolean {
  if (!ratioText) return true;
  if (arFlag && text.includes(arFlag)) return true;
  const escaped = ratioText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^0-9.:])${escaped}(?:$|[^0-9.:])`).test(text);
}

const ASPECT_TAG_RE = /(?:画幅比例\s*[:：]?\s*|--ar\s+)\d+(?:\.\d+)?:\d+(?:\.\d+)?/i;
/** Junction separators/punctuation that must not sit before the ratio tag. */
const TRAILING_JUNCTION_RE = /[\s，,、。．.；;：:！!？?…～~·—–]+$/u;
/** Leading junk punctuation immediately before an existing tag (self-heal view). */
const JUNCTION_PREFIX_RE = '[\\s，,、。．.；;：:！!？?…～~·—–]*';
const ASPECT_TAG_JUNCTION_GLOBAL_RE = new RegExp(
  `${JUNCTION_PREFIX_RE}(?:画幅比例\\s*[:：]?\\s*|--ar\\s+)\\d+(?:\\.\\d+)?:\\d+(?:\\.\\d+)?`,
  'gi',
);
const ASPECT_TAG_ZH_JUNCTION_GLOBAL_RE = new RegExp(
  `${JUNCTION_PREFIX_RE}画幅比例\\s*[:：]?\\s*\\d+(?:\\.\\d+)?:\\d+(?:\\.\\d+)?`,
  'gi',
);

/**
 * Append the program-written aspect-ratio tag, normalizing the junction first:
 * a short prompt ending in 。！？… must never yield "。，画幅比例 2:3".
 */
export function appendAspectRatioTag(shortPrompt: string, ratioText: string): string {
  if (!ratioText) return shortPrompt;
  const tag = `画幅比例 ${ratioText}`;
  const base = shortPrompt.replace(TRAILING_JUNCTION_RE, '');
  return base ? `${base}，${tag}` : tag;
}

/**
 * Replace an existing 画幅比例 tag with the new ratio, also healing a dirty
 * junction left by older builds ("层次。，画幅比例 2:3" -> "层次，画幅比例 4:3").
 * Only touches punctuation immediately adjacent to the tag, never body text.
 */
export function replaceAspectRatioTagZh(shortPrompt: string, ratioText: string): string {
  if (!ratioText) return shortPrompt;
  const tag = `画幅比例 ${ratioText}`;
  return shortPrompt.replace(
    ASPECT_TAG_ZH_JUNCTION_GLOBAL_RE,
    (m: string, offset: number) => (offset === 0 ? tag : `，${tag}`),
  );
}

export function ensureShortPromptAspectRatio(
  shortPrompt: string,
  ratioText: string,
  arFlag = '',
): string {
  if (!ratioText) return shortPrompt;
  const tag = `画幅比例 ${ratioText}`;
  if (ASPECT_TAG_RE.test(shortPrompt)) {
    // Junction-aware replace: also heals "。，" left by older builds (and keeps
    // converting legacy --ar tags to the canonical 画幅比例 tag).
    return shortPrompt.replace(
      ASPECT_TAG_JUNCTION_GLOBAL_RE,
      (m: string, offset: number) => (offset === 0 ? tag : `，${tag}`),
    );
  }
  if (hasAspectRatio(shortPrompt, ratioText, arFlag)) return shortPrompt;
  return shortPrompt ? appendAspectRatioTag(shortPrompt, ratioText) : tag;
}

export function resolvePromptAspectRatio(
  physics?: Pick<PhysicsResult, 'aspectRatio' | 'closestStandardRatio'>,
): string {
  const standard = physics?.closestStandardRatio?.replace(/^--ar\s+/i, '').trim() ?? '';
  return standard || physics?.aspectRatio?.trim() || '';
}

/** Normalize untrusted LLM JSON (and legacy records) into the simplified CompiledResult. */
export function normalizeCompiledResult(raw: unknown, physics?: PhysicsResult): CompiledResult {
  const root = asObj(raw);
  const arFlag = physics?.closestStandardRatio?.trim() ?? '';
  const ratioText = resolvePromptAspectRatio(physics);

  // Support legacy 4-tab schema seamlessly when loading older IndexedDB records
  if (!root.json_prompt && (root.taxonomy || root.slot_template || root.compiled_prompts)) {
    const tax = asObj(root.taxonomy);
    const cp = asObj(root.compiled_prompts);
    const st = asObj(root.slot_template);
    const slots = Array.isArray(st.slots) ? st.slots : [];
    const firstSlot = asObj(slots[0]);
    const defaultSubj = asStr(firstSlot.original_value_zh);
    const tplRaw = asStr(st.template_string_zh) || asStr(cp.natural_language_zh);
    const shortPrompt = ensureShortPromptAspectRatio(
      tplRaw.includes('{{slot_1}}')
        ? tplRaw.replace(/\{\{slot_1\}\}/g, defaultSubj)
        : tplRaw,
      ratioText,
      arFlag,
    );
    return {
      category: asStr(tax.category) || '未分类',
      tags: asStrArr(tax.core_dna_tags),
      json_prompt: {
        aspect_ratio: ratioText,
        subject: defaultSubj,
        style_medium: asStr(tax.category),
        composition_camera: '',
        lighting_atmosphere: '',
        color_palette: '',
        details_texture: asStr(cp.natural_language_zh),
      },
      short_prompt: shortPrompt,
    };
  }

  const jpRaw = asObj(root.json_prompt);
  const json_prompt: CompiledResult['json_prompt'] = {
    aspect_ratio: ratioText || asStr(jpRaw.aspect_ratio),
  };
  for (const [k, v] of Object.entries(jpRaw)) {
    if (k !== 'aspect_ratio' && typeof v === 'string') {
      json_prompt[k] = v;
    }
  }

  let shortPrompt = asStr(root.short_prompt);
  if (!shortPrompt && root.short_template) {
    const st = asObj(root.short_template);
    const defaultSubj = asStr(st.default_subject) || json_prompt.subject || '';
    const tpl = asStr(st.template);
    shortPrompt = tpl.includes('{{subject}}')
      ? tpl.replace(/\{\{subject\}\}/g, defaultSubj)
      : tpl;
  }
  if (!shortPrompt) {
    shortPrompt = Object.entries(json_prompt)
      .filter(([k, v]) => k !== 'aspect_ratio' && Boolean(v))
      .map(([, v]) => v)
      .join('，');
  }
  shortPrompt = ensureShortPromptAspectRatio(shortPrompt, ratioText, arFlag);

  return {
    category: asStr(root.category) || '未分类',
    tags: asStrArr(root.tags),
    json_prompt,
    short_prompt: shortPrompt,
  };
}

/** Robust JSON object extraction — strips accidental markdown fences / prose. */
export function extractJsonObject(raw: string): Record<string, unknown> {
  let t = raw.trim();
  t = t
    .replace(/^```[a-zA-Z]*[ \t]*\r?\n?/, '')
    .replace(/\r?\n?[ \t]*```\s*$/, '')
    .trim();
  const s = t.indexOf('{');
  const e = t.lastIndexOf('}');
  if (s === -1 || e === -1 || e <= s) {
    throw new Error('模型响应中未找到 JSON 对象');
  }
  try {
    return asObj(JSON.parse(t.slice(s, e + 1)));
  } catch (err) {
    throw new Error(`JSON 解析失败: ${String(err)}`);
  }
}

/**
 * Streaming-tolerant partial JSON extraction for incremental field rendering.
 * Balances the truncated LLM text (force-closes the open string + open containers)
 * and returns every field closed so far plus the currently-streaming fragment.
 * Returns null when nothing parseable has arrived yet (caller keeps previous snapshot).
 */
export function extractPartialCompileFields(raw: string): PartialCompileSnapshot | null {
  const start = raw.indexOf('{');
  if (start === -1) return null;
  const prefix = raw.slice(start);

  // Walk the JSON prefix, tracking string state and open containers.
  const stack: Array<'{' | '['> = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      stack.pop();
    }
  }
  if (escaped) return null; // dangling backslash — wait for the next chunk
  let base = inString ? `${prefix}"` : prefix;
  let closers = '';
  for (let i = stack.length - 1; i >= 0; i--) closers += stack[i] === '{' ? '}' : ']';

  const candidates = [
    base + closers,
    // Cut right after a key name / trailing comma: drop the dangling fragment and retry.
    base.replace(/,\s*"[^"]*"\s*:?\s*$/, '').replace(/,\s*$/, '') + closers,
  ];

  let parsed: Record<string, unknown> | null = null;
  for (const candidate of candidates) {
    try {
      const obj: unknown = JSON.parse(candidate);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
        break;
      }
    } catch {
      /* try next candidate */
    }
  }
  if (!parsed) return null;

  const snap: PartialCompileSnapshot = {};
  if (typeof parsed.category === 'string' && parsed.category) snap.category = parsed.category;
  if (Array.isArray(parsed.tags)) {
    const tags = parsed.tags.filter((x): x is string => typeof x === 'string' && x.length > 0);
    if (tags.length > 0) snap.tags = tags;
  }
  if (parsed.json_prompt && typeof parsed.json_prompt === 'object' && !Array.isArray(parsed.json_prompt)) {
    const jp: Record<string, string> = {};
    for (const [k, v] of Object.entries(asObj(parsed.json_prompt))) {
      if (typeof v === 'string' && v) jp[k] = v;
    }
    if (Object.keys(jp).length > 0) snap.json_prompt = jp;
  }
  if (typeof parsed.short_prompt === 'string' && parsed.short_prompt) {
    snap.short_prompt = parsed.short_prompt;
  }
  return Object.keys(snap).length > 0 ? snap : null;
}

export interface CompileImageSource {
  dataUrl?: string;
  imageToken?: string;
  srcUrl?: string;
}

export interface CompilePortOptions {
  /** Bypass the local content-hash compile cache (强制重新编译). */
  force?: boolean;
  /** Called when the result was served from the local compile cache. */
  onCached?: () => void;
}

export function compileViaPort(
  source: string | CompileImageSource,
  physics: PhysicsResult,
  onProgress?: (p: CompileProgress) => void,
  portOpts?: CompilePortOptions,
): { promise: Promise<CompiledResult>; cancel: () => void } {
  let cancelled = false;
  let settled = false;
  let port: chrome.runtime.Port | null = null;
  let rejectFn: ((err: Error) => void) | null = null;

  const closePort = () => {
    try {
      port?.disconnect();
    } catch {
      /* ignore */
    }
    port = null;
  };

  const promise = new Promise<CompiledResult>((resolve, reject) => {
    rejectFn = reject;
    try {
      port = chrome.runtime.connect({ name: 'vrc-compile' });
    } catch (err) {
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      closePort();
      fn();
    };

    port.onMessage.addListener(
      (msg: {
        type?: string;
        phase?: StreamPhase;
        chars?: number;
        probe?: 'ok' | 'warn';
        partial?: PartialCompileSnapshot;
        data?: CompiledResult;
        error?: string;
        cached?: boolean;
      }) => {
        if (msg?.type === 'progress' && msg.phase) {
          const p: CompileProgress = {
            phase: msg.phase,
            chars: msg.chars ?? 0,
            probe: msg.probe,
          };
          if (msg.partial) p.partial = msg.partial;
          onProgress?.(p);
        } else if (msg?.type === 'done' && msg.data) {
          finish(() => {
            if (msg.cached) portOpts?.onCached?.();
            resolve(msg.data as CompiledResult);
          });
        } else if (msg?.type === 'error') {
          finish(() => reject(new Error(msg.error || 'Vision 编译失败')));
        }
      },
    );

    port.onDisconnect.addListener(() => {
      const lastErr = chrome.runtime.lastError?.message;
      finish(() =>
        reject(new Error(cancelled ? '已取消编译' : lastErr || '后台编译连接已断开')),
      );
    });

    const payload = typeof source === 'string' ? { dataUrl: source } : source;
    port.postMessage({
      type: 'VISION_COMPILE_START',
      ...payload,
      physics,
      force: portOpts?.force === true,
    });
  });

  const cancel = () => {
    cancelled = true;
    try {
      port?.postMessage({ type: 'CANCEL' });
    } catch {
      /* ignore */
    }
    if (!settled) {
      settled = true;
      closePort();
      rejectFn?.(new Error('已取消编译'));
    }
  };

  return { promise, cancel };
}

export async function fetchModelsViaBackground(s: ExtensionSettings): Promise<string[]> {
  const res = (await chrome.runtime.sendMessage({
    type: 'FETCH_MODELS',
    settings: s,
  })) as { ok?: boolean; models?: string[]; error?: string } | undefined;
  if (!res?.ok || !Array.isArray(res.models)) {
    throw new Error(res?.error ?? '拉取可用模型失败');
  }
  return res.models;
}

function normalizeVisionBaseUrl(raw: string): string {
  return raw
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(?:chat\/completions|models)(?:\?.*)?$/i, '')
    .replace(/\/+$/, '');
}

function getVisionBaseUrlCandidates(raw: string): string[] {
  const clean = normalizeVisionBaseUrl(raw) || 'https://api.openai.com/v1';
  if (/\/v\d+(?:alpha|beta)?$/i.test(clean) || /\/openai$/i.test(clean)) {
    return [clean];
  }
  try {
    const u = new URL(clean);
    if (u.pathname === '/' || u.pathname === '') {
      return [`${clean}/v1`, clean];
    }
  } catch {
    /* ignore invalid URL */
  }
  return [clean, `${clean}/v1`];
}

export async function fetchAvailableModels(s: ExtensionSettings): Promise<string[]> {
  const candidates = getVisionBaseUrlCandidates(s.baseUrl);
  const headers: Record<string, string> = {};
  if (s.apiKey.trim()) headers.Authorization = `Bearer ${s.apiKey.trim()}`;

  let lastStatus = 404;
  let lastBody = '';
  for (const base of candidates) {
    const res = await fetch(`${base}/models`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
    });
    if (res.ok) {
      const j = (await res.json()) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ id?: string; name?: string }>;
      };
      const list = Array.isArray(j.data)
        ? j.data.map((m) => m?.id)
        : Array.isArray(j.models)
          ? j.models.map((m) => m?.id ?? m?.name)
          : [];
      const ids = list.filter((x): x is string => typeof x === 'string' && x.length > 0);
      return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
    }
    lastStatus = res.status;
    lastBody = await res.text().catch(() => '');
    if (![404, 405, 501].includes(res.status)) {
      throw new Error(`拉取模型列表失败 ${res.status}: ${lastBody.slice(0, 200)}`);
    }
  }
  throw new Error(`拉取模型列表失败 ${lastStatus}: ${lastBody.slice(0, 200)}`);
}

export interface FetchedImagePayload {
  dataUrl: string;
  width?: number;
  height?: number;
}

export interface AnalyzeImageUrlResponse {
  needsDomRasterize?: boolean;
  dataUrl?: string;
  imageToken?: string;
  physics?: PhysicsResult;
  thumbnail?: string;
}

export async function analyzeImageUrlViaBackground(
  url: string,
): Promise<AnalyzeImageUrlResponse> {
  const res = (await chrome.runtime.sendMessage({
    type: 'ANALYZE_IMAGE_URL',
    url,
  })) as (AnalyzeImageUrlResponse & { ok?: boolean; error?: string }) | undefined;
  if (!res?.ok) {
    throw new Error(res?.error ?? '图像分析失败');
  }
  return res;
}

async function readUrlInPageContext(url: string): Promise<FetchedImagePayload> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`页面上下文抓图失败 HTTP ${res.status}`);
  const blob = await res.blob();
  if (blob.size > MAX_IMAGE_BYTES) {
    throw new Error(`图像体积超过 30MB 上限 (${Math.round(blob.size / (1024 * 1024))}MB)`);
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('FileReader 读取图像失败'));
    reader.readAsDataURL(blob);
  });
  return { dataUrl };
}

export async function fetchImagePayload(url: string): Promise<FetchedImagePayload> {
  if (/^blob:/i.test(url) && typeof document !== 'undefined') {
    return readUrlInPageContext(url);
  }
  try {
    const res = (await chrome.runtime.sendMessage({
      type: 'FETCH_IMAGE_BASE64',
      url,
    })) as
      | { ok?: boolean; dataUrl?: string; width?: number; height?: number; error?: string }
      | undefined;
    if (res?.ok && res.dataUrl) {
      return { dataUrl: res.dataUrl, width: res.width, height: res.height };
    }
    throw new Error(res?.error ?? '图像获取失败');
  } catch (err) {
    if (typeof document !== 'undefined' && /^data:|^blob:/i.test(url)) {
      return readUrlInPageContext(url);
    }
    throw err;
  }
}

export async function callVisionApi(
  dataUrl: string,
  physics: PhysicsResult,
  s: ExtensionSettings,
  options?: CompileOptions,
): Promise<CompiledResult> {
  if (!s.apiKey.trim()) throw new Error('未配置 API Key — 请打开 Settings 填写 BYOK 密钥');
  if (!s.model.trim()) throw new Error('未配置视觉模型 — 请打开 Settings 填写或拉取视觉模型名');
  const digest = buildPhysicsDigest(physics);
  const userText =
    `【前端 Canvas 预提取物理元数据】\n` +
    `${digest}\n\n` +
    `请对随附图像执行单步双输出视觉逆向编译，仅输出一个合法 JSON 对象（同时包含 json_prompt 与 short_prompt）。`;
  // Single-step dual-output: one vision LLM call produces json_prompt + short_prompt together.
  // Aspect ratio stays deterministic in code (normalizeCompiledResult hard-writes it from physics).
  const text = await callOpenAI(SINGLE_STEP_VISUAL_SYSTEM_PROMPT, dataUrl, userText, s, options);
  const root = extractJsonObject(text);
  return normalizeCompiledResult(root, physics);
}

export function splitDataUrl(dataUrl: string): [string, string] {
  const m = dataUrl.match(/^data:([^;]+);base64,(.*)$/s);
  if (!m) throw new Error('非法 base64 Data URL');
  return [m[1], m[2]];
}

async function postOpenAI(
  base: string,
  systemPrompt: string,
  dataUrl: string | null,
  userText: string,
  s: ExtensionSettings,
  useJsonFormat: boolean,
  signal: AbortSignal,
): Promise<Response> {
  const userContent = dataUrl
    ? [
        { type: 'text', text: userText },
        { type: 'image_url', image_url: { url: dataUrl } },
      ]
    : userText;
  const body: Record<string, unknown> = {
    model: s.model.trim(),
    temperature: 0.4,
    stream: true,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
  };
  if (useJsonFormat) body.response_format = { type: 'json_object' };
  return fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${s.apiKey.trim()}`,
    },
    signal,
    body: JSON.stringify(body),
  });
}

class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly rawBody = '',
  ) {
    super(message);
  }
}

/** Shared response-body reader: buffered JSON payload or throttled SSE stream. */
async function readVisionResponse(
  res: Response,
  idle: ReturnType<typeof createIdleController>,
  options?: CompileOptions,
): Promise<string> {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json') && !ct.includes('event-stream')) {
    idle.arm('idle');
    const j = (await res.json()) as {
      error?: { message?: string } | string;
      choices?: Array<{ message?: { content?: string } }>;
    };
    if (j?.error) {
      const msg = typeof j.error === 'string' ? j.error : j.error.message || JSON.stringify(j.error);
      throw new Error(`OpenAI 兼容接口错误: ${msg.slice(0, 300)}`);
    }
    const content = j?.choices?.[0]?.message?.content ?? '';
    options?.onProgress?.({ phase: 'streaming', chars: content.length });
    return content;
  }

  let acc = '';
  let sseError = '';
  let lastSnapshot: PartialCompileSnapshot | null = null;
  let lastPushPhase: StreamPhase | null = null;
  let lastPushAt = 0;
  const emitProgress = (p: CompileProgress) => {
    const now = Date.now();
    // Phase transitions push immediately; same-phase updates throttle to ~100ms
    // so per-token chunks never fan out into per-token HUD renders.
    if (p.phase === lastPushPhase && now - lastPushAt < PARTIAL_PUSH_INTERVAL_MS) return;
    lastPushPhase = p.phase;
    lastPushAt = now;
    options?.onProgress?.(p);
  };
  const emitStreaming = () => {
    const snap = extractPartialCompileFields(acc);
    if (snap) lastSnapshot = snap;
    const p: CompileProgress = { phase: 'streaming', chars: acc.length };
    if (lastSnapshot) p.partial = lastSnapshot;
    emitProgress(p);
  };
  await consumeSse(res, idle, (payload) => {
    try {
      const chunk = JSON.parse(payload) as {
        error?: { message?: string } | string;
        choices?: Array<{
          delta?: { content?: string; reasoning_content?: string; reasoning?: string };
          message?: { content?: string };
        }>;
      };
      if (chunk.error) {
        sseError =
          typeof chunk.error === 'string'
            ? chunk.error
            : chunk.error.message || JSON.stringify(chunk.error);
      }
      const delta = chunk.choices?.[0]?.delta;
      const msgContent = chunk.choices?.[0]?.message?.content;
      if (
        (typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0) ||
        (typeof delta?.reasoning === 'string' && delta.reasoning.length > 0)
      ) {
        emitProgress({ phase: 'thinking', chars: acc.length });
      }
      if (typeof delta?.content === 'string' && delta.content.length > 0) {
        acc += delta.content;
        emitStreaming();
      } else if (typeof msgContent === 'string' && msgContent.length > 0 && acc.length === 0) {
        acc += msgContent;
        emitStreaming();
      }
    } catch {
      /* ignore non-JSON keepalive lines */
    }
  });
  if (!acc && sseError) {
    throw new Error(`OpenAI 兼容接口错误: ${sseError.slice(0, 300)}`);
  }
  return acc;
}

/** Single request against a known-good base (capability-cache fast path). */
async function callVisionViaBase(
  base: string,
  jsonFormat: boolean,
  systemPrompt: string,
  dataUrl: string | null,
  userText: string,
  s: ExtensionSettings,
  options?: CompileOptions,
): Promise<string> {
  const idle = createIdleController(options?.signal);
  try {
    idle.arm('first');
    options?.onProgress?.({ phase: 'connecting', chars: 0 });
    const res = await postOpenAI(base, systemPrompt, dataUrl, userText, s, jsonFormat, idle.signal);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new HttpStatusError(
        res.status,
        `OpenAI 兼容接口错误 ${res.status}: ${body.slice(0, 300)}`,
        body,
      );
    }
    return await readVisionResponse(res, idle, options);
  } catch (err) {
    throw idle.toError(err);
  } finally {
    idle.cleanup();
  }
}

/** Full blind multi-candidate probe chain (original behavior), recording the winning route. */
async function probeVisionRoute(
  systemPrompt: string,
  dataUrl: string | null,
  userText: string,
  s: ExtensionSettings,
  options?: CompileOptions,
): Promise<{ text: string; versionedBase: string; jsonFormat: boolean }> {
  const candidates = getVisionBaseUrlCandidates(s.baseUrl);
  const idle = createIdleController(options?.signal);
  let probeDelayTimer: ReturnType<typeof setTimeout> | null = null;
  let probeInterval: ReturnType<typeof setInterval> | null = null;
  const stopProbe = () => {
    if (probeDelayTimer) {
      clearTimeout(probeDelayTimer);
      probeDelayTimer = null;
    }
    if (probeInterval) {
      clearInterval(probeInterval);
      probeInterval = null;
    }
  };
  const runProbe = async (base: string) => {
    if (idle.signal.aborted) return;
    try {
      const headers: Record<string, string> = {};
      if (s.apiKey.trim()) headers.Authorization = `Bearer ${s.apiKey.trim()}`;
      await fetch(`${base}/models`, {
        method: 'GET',
        headers,
        signal: AbortSignal.any([idle.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
      });
      if (!idle.signal.aborted) {
        options?.onProgress?.({ phase: 'connecting', chars: 0, probe: 'ok' });
      }
    } catch {
      if (!idle.signal.aborted) {
        options?.onProgress?.({ phase: 'connecting', chars: 0, probe: 'warn' });
      }
    }
  };
  let activeBase = candidates[0];
  let recordedFormat = true;
  try {
    options?.onProgress?.({ phase: 'connecting', chars: 0 });
    probeDelayTimer = setTimeout(() => {
      void runProbe(activeBase);
      probeInterval = setInterval(() => void runProbe(activeBase), PROBE_INTERVAL_MS);
    }, PROBE_INITIAL_DELAY_MS);
    let res: Response | null = null;
    let lastStatus = 404;
    let lastBody = '';

    for (const base of candidates) {
      activeBase = base;
      idle.arm('first');
      let usedFormat = true;
      let candidateRes = await postOpenAI(base, systemPrompt, dataUrl, userText, s, true, idle.signal);
      if (candidateRes.status === 400 || candidateRes.status === 422) {
        idle.arm('first');
        usedFormat = false;
        candidateRes = await postOpenAI(base, systemPrompt, dataUrl, userText, s, false, idle.signal);
      }
      if (candidateRes.ok) {
        res = candidateRes;
        recordedFormat = usedFormat;
        break;
      }
      lastStatus = candidateRes.status;
      lastBody = await candidateRes.text().catch(() => '');
      if (![404, 405, 501].includes(candidateRes.status)) {
        throw new Error(`OpenAI 兼容接口错误 ${candidateRes.status}: ${lastBody.slice(0, 300)}`);
      }
    }

    if (!res) {
      throw new Error(`OpenAI 兼容接口错误 ${lastStatus}: ${lastBody.slice(0, 300)}`);
    }

    stopProbe();
    const text = await readVisionResponse(res, idle, options);
    return { text, versionedBase: activeBase, jsonFormat: recordedFormat };
  } catch (err) {
    throw idle.toError(err);
  } finally {
    stopProbe();
    idle.cleanup();
  }
}

async function callOpenAI(
  systemPrompt: string,
  dataUrl: string | null,
  userText: string,
  s: ExtensionSettings,
  options?: CompileOptions,
): Promise<string> {
  const keyBase = normalizeVisionBaseUrl(s.baseUrl) || 'https://api.openai.com/v1';
  const model = s.model.trim();
  const cached = await getVisionCapability(keyBase, model);
  if (cached) {
    try {
      return await callVisionViaBase(
        cached.versionedBase,
        cached.jsonFormat,
        systemPrompt,
        dataUrl,
        userText,
        s,
        options,
      );
    } catch (err) {
      if (err instanceof HttpStatusError && INVALIDATING_STATUS.has(err.status)) {
        // Cached route went stale — invalidate and seamlessly re-run the full probe chain.
        invalidateVisionCapability(keyBase, model);
      } else {
        throw err;
      }
    }
  }
  const probed = await probeVisionRoute(systemPrompt, dataUrl, userText, s, options);
  setVisionCapability(keyBase, model, {
    versionedBase: probed.versionedBase,
    jsonFormat: probed.jsonFormat,
  });
  return probed.text;
}
