import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const proj = path.resolve(here, '..');
const dist = path.join(proj, '.output', 'chrome-mv3');
const imgPath = path.join(here, 'fixtures', 'test-image.jpg');
const profileDir = path.join(proj, 'test', '.tmp-perf-profile');
const scratchDir = path.join(proj, '.scratch', 'perf-100x');
const baselinePath = path.join(scratchDir, 'baseline-perf.json');
const latestPath = path.join(scratchDir, 'latest-perf.json');

const args = process.argv.slice(2);
const saveBaselineFlag = args.includes('--save-baseline');
const outFlagIdx = args.indexOf('--out');
const customOutPath =
  outFlagIdx !== -1 && args[outFlagIdx + 1] ? path.resolve(proj, args[outFlagIdx + 1]) : null;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  String(process.env.LOCALAPPDATA ?? '') + '\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const executablePath = CHROME_CANDIDATES.find((p) => p && fs.existsSync(p));
if (!executablePath) throw new Error('Chrome executable not found');
if (!fs.existsSync(path.join(dist, 'manifest.json'))) {
  throw new Error('Extension build missing at .output/chrome-mv3; run npm run build first');
}

fs.rmSync(profileDir, { recursive: true, force: true });

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

function summarizeMs(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    min: sorted.length ? Math.round(sorted[0] * 100) / 100 : 0,
    max: sorted.length ? Math.round(sorted[sorted.length - 1] * 100) / 100 : 0,
    samples: samples.map((v) => Math.round(v * 100) / 100),
  };
}

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return 'n/a';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function transpileSourceFile(relPath) {
  const fullPath = path.join(proj, relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  });
  return transpiled.outputText;
}

const serverState = {
  webp1024Buffer: Buffer.alloc(0),
  sseChunksTarget: 500,
  sseRequests: 0,
  sseChunksSent: 0,
  openRouterRequests: [],
};

function resetOpenRouterLog() {
  serverState.openRouterRequests = [];
}

function resetSseLog() {
  serverState.sseRequests = 0;
  serverState.sseChunksSent = 0;
}

function buildMockCompileJson(includeShort) {
  const base = {
    category: '瑞士国际主义平面海报设计 · Perf Benchmark',
    tags: ['Swiss-Grid', 'Brutalist', 'Typography', 'Offset-Print', 'Minimalist'],
    json_prompt: {
      subject:
        '黑白几何方块与高反差粗体标题文字构成的非对称视觉中心，边缘清晰锐利，左下角包含细小辅助标尺刻度与几何裁切标记',
      style_medium:
        '瑞士国际主义平面海报设计，胶版印刷油墨颗粒质感与哑光米白铜版纸纤维肌理，纯正印刷网格美学',
      composition_camera:
        '12 栏非对称网格排版系统，左上角大号无衬线粗体标题与中下部大面积纯黑矩形几何体形成稳定视觉张力与平衡构图',
      lighting_atmosphere:
        '均匀平面印刷照明质感，零立体阴影，高反差冷峻几何秩序感与现代主义平面构成氛围',
      color_palette:
        '主色纯黑与暖米白纸基底色，点缀高饱和朱红色矩形色块与浅灰网格辅助线',
      details_texture:
        '微粗糙胶版印刷纸张纹理，锐利矢量几何边缘、精密对齐的网格辅助线与清晰印刷油墨边缘',
    },
  };
  if (includeShort) {
    return {
      ...base,
      short_prompt:
        '瑞士国际主义平面海报设计，黑白几何方块与高反差粗体标题非对称视觉中心，12栏网格排版，暖米白铜版纸底配纯黑矩形与朱红色块点缀，均匀平面印刷感，胶版印刷纸纹与锐利矢量边缘',
    };
  }
  return base;
}

function splitStringIntoExactCount(str, count) {
  const n = Math.min(str.length, Math.max(1, count));
  const out = [];
  let prev = 0;
  for (let i = 1; i <= n; i++) {
    const next = Math.round((i * str.length) / n);
    if (next > prev) {
      out.push(str.slice(prev, next));
      prev = next;
    }
  }
  return out;
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url ?? '/').split('?')[0];

  if (urlPath === '/blank') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html><head><title>Blank</title></head><body></body></html>');
    return;
  }

  if (urlPath === '/' || urlPath === '/target') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(
      '<!doctype html><html><head><title>VRC Perf Target</title></head>' +
        '<body style="margin:0;background:#111">' +
        '<img id="target" src="/img.jpg" width="720" style="display:block" />' +
        '</body></html>',
    );
    return;
  }

  if (urlPath === '/webp-page') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(
      '<!doctype html><html><head><title>VRC WebP 1024</title></head>' +
        '<body style="margin:0;background:#111">' +
        '<img id="webp-target" src="/webp-1024.webp" width="512" style="display:block" />' +
        '</body></html>',
    );
    return;
  }

  if (urlPath === '/img.jpg') {
    res.setHeader('Content-Type', 'image/jpeg');
    fs.createReadStream(imgPath).pipe(res);
    return;
  }

  if (urlPath === '/webp-1024.webp') {
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.end(serverState.webp1024Buffer);
    return;
  }

  if (urlPath === '/v1/models') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }, { id: 'qwen-vl-max' }] }));
    return;
  }

  if (urlPath === '/v1/chat/completions' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      serverState.sseRequests += 1;
      req.socket?.setNoDelay(true);
      let sysPrompt = '';
      try {
        const parsed = JSON.parse(raw);
        sysPrompt = String(parsed?.messages?.[0]?.content ?? '');
      } catch {
      }
      const isConverge = sysPrompt.includes('Agent 1') || sysPrompt.includes('SHORT_CONVERGE');
      const isSingleStep = !isConverge && sysPrompt.includes('short_prompt');

      let payloadObj;
      let chunkBudget;
      if (isConverge) {
        payloadObj = {
          short_prompt:
            '瑞士国际主义平面海报设计，黑白几何方块与高反差粗体标题非对称视觉中心，12栏网格排版，暖米白铜版纸底配纯黑矩形与朱红色块点缀，均匀平面印刷感，胶版印刷纸纹与锐利矢量边缘',
        };
        chunkBudget = 100;
      } else if (isSingleStep) {
        payloadObj = buildMockCompileJson(true);
        chunkBudget = serverState.sseChunksTarget;
      } else {
        payloadObj = buildMockCompileJson(false);
        chunkBudget = 400;
      }

      const jsonStr = JSON.stringify(payloadObj);
      const chunks = [];
      const thinkingCount = Math.min(40, Math.floor(chunkBudget / 5));
      for (let i = 0; i < thinkingCount; i++) {
        chunks.push({ choices: [{ delta: { reasoning_content: `step-${i} ` } }] });
      }
      const contentSlices = splitStringIntoExactCount(jsonStr, chunkBudget - thinkingCount);
      for (const slice of contentSlices) {
        chunks.push({ choices: [{ delta: { content: slice } }] });
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });

      let idx = 0;
      const batchSize = 3;
      const sendNext = () => {
        if (idx < chunks.length) {
          const end = Math.min(chunks.length, idx + batchSize);
          while (idx < end) {
            res.write(`data: ${JSON.stringify(chunks[idx++])}\n\n`);
            serverState.sseChunksSent += 1;
          }
          setTimeout(sendNext, 12);
        } else {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      };
      sendNext();
    });
    return;
  }

  if (
    (urlPath === '/openrouter/v1/images/edits' ||
      urlPath === '/openrouter/v1/images/generations') &&
    req.method === 'POST'
  ) {
    let bytes = 0;
    req.on('data', (c) => (bytes += c.length));
    req.on('end', () => {
      serverState.openRouterRequests.push({ endpoint: urlPath, status: 404, uploadBytes: bytes });
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'Not Found', code: 404 } }));
    });
    return;
  }

  if (urlPath === '/openrouter/v1/chat/completions' && req.method === 'POST') {
    let bytes = 0;
    req.on('data', (c) => (bytes += c.length));
    req.on('end', () => {
      serverState.openRouterRequests.push({ endpoint: urlPath, status: 200, uploadBytes: bytes });
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                images: [
                  {
                    type: 'image_url',
                    image_url: { url: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' },
                  },
                ],
              },
            },
          ],
        }),
      );
    });
    return;
  }

  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error: { message: 'Not Found', code: 404 } }));
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;

const crossServer = http.createServer((req, res) => {
  const urlPath = (req.url ?? '/').split('?')[0];
  if (urlPath === '/webp-1024.webp') {
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.end(serverState.webp1024Buffer);
    return;
  }
  res.statusCode = 404;
  res.end('not found');
});
await new Promise((r) => crossServer.listen(0, '127.0.0.1', r));
const CROSS_PORT = crossServer.address().port;

const browser = await puppeteer.launch({
  executablePath,
  headless: false,
  defaultViewport: { width: 1280, height: 800 },
  ignoreDefaultArgs: ['--disable-extensions'],
  enableExtensions: [dist],
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--enable-unsafe-extension-debugging',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--disable-gpu',
    '--window-size=1280,800',
  ],
});

async function attachIsolatedHooks(page) {
  const cdp = await page.createCDPSession();
  const contexts = [];
  cdp.on('Runtime.executionContextCreated', (ev) => contexts.push(ev.context));
  await cdp.send('Runtime.enable');
  await page.waitForFunction(() => true);
  const deadline = Date.now() + 5000;
  let extCtx = null;
  while (Date.now() < deadline) {
    extCtx = contexts.find((c) => c.origin && c.origin.startsWith('chrome-extension://'));
    if (extCtx) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!extCtx) throw new Error('Extension isolated execution context not found');

  await cdp.send('Runtime.evaluate', {
    contextId: extCtx.id,
    expression: `(() => {
      if (globalThis.__vrcPerfHooked) return;
      globalThis.__vrcPerfHooked = true;
      globalThis.__vrcIpcLogs = [];
      globalThis.__vrcPortProgressCount = 0;
      const enc = new TextEncoder();
      const origSend = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = function(msg, ...rest) {
        const reqBytes = enc.encode(JSON.stringify(msg ?? null)).length;
        const t0 = performance.now();
        const entry = {
          type: msg?.type ?? 'unknown',
          reqBytes,
          resBytes: 0,
          totalBytes: reqBytes,
          resMime: null,
          ok: null,
          error: null,
          durationMs: 0,
        };
        globalThis.__vrcIpcLogs.push(entry);
        const p = origSend(msg, ...rest);
        if (p && typeof p.then === 'function') {
          return p.then(
            (res) => {
              entry.durationMs = performance.now() - t0;
              entry.ok = Boolean(res?.ok);
              if (typeof res?.dataUrl === 'string') {
                const m = /^data:([^;,]+)/i.exec(res.dataUrl);
                entry.resMime = m ? m[1] : null;
              } else if (typeof res?.thumbnail === 'string') {
                const m = /^data:([^;,]+)/i.exec(res.thumbnail);
                entry.resMime = m ? m[1] : null;
              }
              try {
                entry.resBytes = enc.encode(JSON.stringify(res ?? null)).length;
              } catch (err) {
                entry.resBytes = -1;
                entry.error = String(err);
              }
              entry.totalBytes = entry.reqBytes + Math.max(0, entry.resBytes);
              return res;
            },
            (err) => {
              entry.durationMs = performance.now() - t0;
              entry.ok = false;
              entry.error = err instanceof Error ? err.message : String(err);
              throw err;
            },
          );
        }
        return p;
      };
      const origConnect = chrome.runtime.connect.bind(chrome.runtime);
      chrome.runtime.connect = function(connectInfo) {
        const port = origConnect(connectInfo);
        const origAddListener = port.onMessage.addListener.bind(port.onMessage);
        port.onMessage.addListener = function(cb) {
          return origAddListener((msg, p) => {
            if (msg?.type === 'progress') {
              globalThis.__vrcPortProgressCount += 1;
            }
            return cb(msg, p);
          });
        };
        return port;
      };
    })()`,
  });

  return {
    cdp,
    contextId: extCtx.id,
    async resetIpc() {
      await cdp.send('Runtime.evaluate', {
        contextId: extCtx.id,
        expression: 'globalThis.__vrcIpcLogs = []; globalThis.__vrcPortProgressCount = 0;',
      });
    },
    async getIpcState() {
      const r = await cdp.send('Runtime.evaluate', {
        contextId: extCtx.id,
        expression: '({ logs: globalThis.__vrcIpcLogs, portProgressCount: globalThis.__vrcPortProgressCount })',
        returnByValue: true,
      });
      return r.result.value;
    },
    async triggerOpenIdle() {
      await cdp.send('Runtime.evaluate', {
        contextId: extCtx.id,
        expression:
          "window.dispatchEvent(new CustomEvent('vrc:open', { detail: { fromAction: true, x: 60, y: 60 } }))",
      });
    },
  };
}

async function shadowClick(page, query, index = 0) {
  return page.evaluate(
    (q, idx) => {
      const host = [...document.body.children].find((el) => el.shadowRoot);
      if (!host?.shadowRoot) return false;
      const btns = [...host.shadowRoot.querySelectorAll('button')];
      const matches = btns.filter((b) => b.title === q || (b.textContent ?? '').includes(q));
      const btn = matches[idx];
      if (!btn) return false;
      btn.click();
      return true;
    },
    query,
    index,
  );
}

async function shadowText(page) {
  return page.evaluate(() => {
    const host = [...document.body.children].find((el) => el.shadowRoot);
    return host ? host.shadowRoot.textContent : '';
  });
}

async function generateAssetsInBrowser(page) {
  return page.evaluate(async () => {
    function makePatternCanvas(size, noiseRatio) {
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      const imgData = ctx.createImageData(size, size);
      const d = imgData.data;
      let seed = 1337;
      const noisyRows = Math.floor(size * noiseRatio);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const i = (y * size + x) * 4;
          if (y < noisyRows) {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            d[i] = seed & 255;
            d[i + 1] = (seed >>> 8) & 255;
            d[i + 2] = (seed >>> 16) & 255;
          } else {
            d[i] = (x * 255) / size;
            d[i + 1] = (y * 255) / size;
            d[i + 2] = ((x + y) * 127) / size;
          }
          d[i + 3] = 255;
        }
      }
      ctx.putImageData(imgData, 0, 0);
      return canvas;
    }

    const webpCanvas = makePatternCanvas(1024, 0.35);
    const webpBlob = await new Promise((r) => webpCanvas.toBlob(r, 'image/webp', 0.9));
    const webpBytes = Array.from(new Uint8Array(await webpBlob.arrayBuffer()));

    let gen400 = '';
    for (const q of [0.95, 0.92, 0.9, 0.85, 0.8]) {
      const c = makePatternCanvas(720, 0.48);
      const candidate = c.toDataURL('image/jpeg', q);
      gen400 = candidate;
      if (candidate.length >= 380_000 && candidate.length <= 440_000) break;
    }
    if (gen400.length < 380_000) {
      const c = makePatternCanvas(720, 0.72);
      gen400 = c.toDataURL('image/jpeg', 0.96);
    }

    const gen18Canvas = makePatternCanvas(192, 0.55);
    const gen18 = gen18Canvas.toDataURL('image/jpeg', 0.88);

    const thumbCanvas = makePatternCanvas(256, 0.2);
    const thumb = thumbCanvas.toDataURL('image/jpeg', 0.82);

    const phys100Canvas = makePatternCanvas(100, 0.3);
    const phys100 = phys100Canvas.toDataURL('image/png');

    return { webpBytes, gen400, gen18, thumb, phys100 };
  });
}

async function clearRecordsInWorker(worker) {
  await worker.evaluate(async () => {
    const dbs = await indexedDB.databases();
    if (!dbs.some((d) => d.name === 'vrc-history')) return;
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('vrc-history');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const stores = ['records', 'assets', 'blobs', 'record_blobs', 'asset_blobs'].filter((s) =>
          db.objectStoreNames.contains(s),
        );
        if (stores.length === 0) {
          db.close();
          resolve();
          return;
        }
        const tx = db.transaction(stores, 'readwrite');
        for (const s of stores) tx.objectStore(s).clear();
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      };
    });
  });
}

async function seedRecordsInWorker(worker, { count, imagesPerRecord, imageDataUrl, thumbDataUrl }) {
  return worker.evaluate(
    async ({ count: total, imagesPerRecord: imgCount, imageDataUrl: imgUrl, thumbDataUrl: thumb }) => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('vrc-history');
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains('records')) {
            const s = d.createObjectStore('records', { keyPath: 'id' });
            s.createIndex('createdAt', 'createdAt');
          }
          if (!d.objectStoreNames.contains('assets')) {
            const a = d.createObjectStore('assets', { keyPath: 'id' });
            a.createIndex('createdAt', 'createdAt');
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      const hasV3Blobs = db.objectStoreNames.contains('blobs');
      const now = Date.now();
      let approxBytes = 0;

      if (!hasV3Blobs) {
        const batchSize = 20;
        for (let start = 0; start < total; start += batchSize) {
          await new Promise((resolve, reject) => {
            const tx = db.transaction('records', 'readwrite');
            const store = tx.objectStore('records');
            for (let i = start; i < Math.min(total, start + batchSize); i++) {
              const generatedImages = [];
              for (let j = 0; j < imgCount; j++) {
                generatedImages.push({
                  id: `gen-${i}-${j}`,
                  createdAt: now - i * 1000 - j,
                  dataUrl: imgUrl,
                  prompt: `benchmark prompt ${i} variant ${j}`,
                  source: j % 2 === 0 ? 'json' : 'short',
                  referenceSummary: '无垫图',
                });
              }
              const rec = {
                id: `rec-${String(i).padStart(4, '0')}`,
                createdAt: now - i * 2000,
                srcUrl: `http://127.0.0.1/img-${i}.jpg`,
                pageUrl: 'http://127.0.0.1/bench',
                pageTitle: `Perf Seed ${i}`,
                thumbnail: thumb,
                physics: {
                  width: 1024,
                  height: 1024,
                  aspectRatio: '1:1',
                  closestStandardRatio: '--ar 1:1',
                  palette: [
                    { hex: '#111111', percentage: 35, rgb: [17, 17, 17] },
                    { hex: '#EAEAEA', percentage: 25, rgb: [234, 234, 234] },
                    { hex: '#D9381E', percentage: 20, rgb: [217, 56, 30] },
                    { hex: '#555555', percentage: 12, rgb: [85, 85, 85] },
                    { hex: '#999999', percentage: 8, rgb: [153, 153, 153] },
                  ],
                  luminance: {
                    shadows: 30,
                    midtones: 45,
                    highlights: 25,
                    mean: 122.4,
                    stdDev: 44.2,
                    tag: 'Balanced Flat 均衡平调',
                  },
                },
                result: {
                  category: `基准测试样本 #${i}`,
                  tags: ['Perf', 'Bench'],
                  json_prompt: {
                    aspect_ratio: '1:1',
                    subject: `测试主体 ${i}`,
                    style_medium: '平面构成',
                    composition_camera: '居中构图',
                    lighting_atmosphere: '柔和平光',
                    color_palette: '黑白点缀朱红',
                    details_texture: '细微纸纹',
                  },
                  short_prompt: `测试主体 ${i}，平面构成，居中构图，画幅比例 1:1`,
                },
                generatedImages,
              };
              if (i === 0) {
                approxBytes = new TextEncoder().encode(JSON.stringify(rec)).length * total;
              }
              store.put(rec);
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
        }
      } else {
        const m = imgUrl.match(/^data:([^;]+);base64,(.*)$/s);
        const mime = m ? m[1] : 'image/jpeg';
        const bin = m ? atob(m[2]) : '';
        const bytes = new Uint8Array(bin.length);
        for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
        const imgBlob = new Blob([bytes], { type: mime });
        approxBytes = (bytes.length * imgCount + 1200) * total;

        const batchSize = 25;
        for (let start = 0; start < total; start += batchSize) {
          await new Promise((resolve, reject) => {
            const tx = db.transaction(['records', 'blobs'], 'readwrite');
            const store = tx.objectStore('records');
            const blobStore = tx.objectStore('blobs');
            for (let i = start; i < Math.min(total, start + batchSize); i++) {
              const generatedImages = [];
              for (let j = 0; j < imgCount; j++) {
                const blobId = `gen-bench-${i}-${j}`;
                blobStore.put({
                  id: blobId,
                  blob: imgBlob,
                  mime,
                  createdAt: now - i * 1000 - j,
                });
                generatedImages.push({
                  id: `gen-${i}-${j}`,
                  createdAt: now - i * 1000 - j,
                  dataUrl: '',
                  blobId,
                  thumbnail: thumb,
                  prompt: `benchmark prompt ${i} variant ${j}`,
                  source: j % 2 === 0 ? 'json' : 'short',
                  referenceSummary: '无垫图',
                });
              }
              store.put({
                id: `rec-${String(i).padStart(4, '0')}`,
                createdAt: now - i * 2000,
                srcUrl: `http://127.0.0.1/img-${i}.jpg`,
                pageUrl: 'http://127.0.0.1/bench',
                pageTitle: `Perf Seed ${i}`,
                thumbnail: thumb,
                colorFamily: '黑',
                searchText: `perf seed ${i} 基准测试样本 #${i} 测试主体 ${i}`,
                physics: {
                  width: 1024,
                  height: 1024,
                  aspectRatio: '1:1',
                  closestStandardRatio: '--ar 1:1',
                  palette: [
                    { hex: '#111111', percentage: 35, rgb: [17, 17, 17] },
                    { hex: '#EAEAEA', percentage: 25, rgb: [234, 234, 234] },
                    { hex: '#D9381E', percentage: 20, rgb: [217, 56, 30] },
                    { hex: '#555555', percentage: 12, rgb: [85, 85, 85] },
                    { hex: '#999999', percentage: 8, rgb: [153, 153, 153] },
                  ],
                  luminance: {
                    shadows: 30,
                    midtones: 45,
                    highlights: 25,
                    mean: 122.4,
                    stdDev: 44.2,
                    tag: 'Balanced Flat 均衡平调',
                  },
                },
                result: {
                  category: `基准测试样本 #${i}`,
                  tags: ['Perf', 'Bench'],
                  json_prompt: {
                    aspect_ratio: '1:1',
                    subject: `测试主体 ${i}`,
                    style_medium: '平面构成',
                    composition_camera: '居中构图',
                    lighting_atmosphere: '柔和平光',
                    color_palette: '黑白点缀朱红',
                    details_texture: '细微纸纹',
                  },
                  short_prompt: `测试主体 ${i}，平面构成，居中构图，画幅比例 1:1`,
                },
                generatedImages,
              });
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
        }
      }

      db.close();
      return { total, imgCount, approxBytes, schemaVersion: hasV3Blobs ? 3 : 2 };
    },
    { count, imagesPerRecord, imageDataUrl, thumbDataUrl },
  );
}

function measureBundle() {
  const manifest = JSON.parse(fs.readFileSync(path.join(dist, 'manifest.json'), 'utf8'));
  let contentJsBytes = 0;
  let contentCssBytes = 0;
  for (const cs of manifest.content_scripts ?? []) {
    for (const jsFile of cs.js ?? []) {
      const p = path.join(dist, jsFile);
      if (fs.existsSync(p)) contentJsBytes += fs.statSync(p).size;
    }
    for (const cssFile of cs.css ?? []) {
      const p = path.join(dist, cssFile);
      if (fs.existsSync(p)) contentCssBytes += fs.statSync(p).size;
    }
  }
  for (const war of manifest.web_accessible_resources ?? []) {
    for (const resFile of war.resources ?? []) {
      if (resFile.endsWith('.css')) {
        const p = path.join(dist, resFile);
        if (fs.existsSync(p)) contentCssBytes += fs.statSync(p).size;
      }
    }
  }
  const bgFile = manifest.background?.service_worker;
  const backgroundJsBytes =
    bgFile && fs.existsSync(path.join(dist, bgFile)) ? fs.statSync(path.join(dist, bgFile)).size : 0;
  return {
    contentJsBytes,
    contentCssBytes,
    contentTotalBytes: contentJsBytes + contentCssBytes,
    backgroundJsBytes,
  };
}

async function measureBlankIdle(worker) {
  await worker.evaluate(() => {
    if (!globalThis.__vrcSwIpcInstalled) {
      globalThis.__vrcSwIpcInstalled = true;
      globalThis.__vrcSwIpcEvents = [];
      chrome.runtime.onMessage.addListener((msg, sender) => {
        if (!sender?.tab) return;
        const reqBytes = new TextEncoder().encode(JSON.stringify(msg ?? null)).length;
        globalThis.__vrcSwIpcEvents.push({
          type: String(msg?.type ?? 'unknown'),
          reqBytes,
        });
      });
    }
  });

  const loadSamples = [];
  const scriptSamples = [];
  let shadowHostMounted = false;
  let lastIdleEvents = [];

  for (let i = 0; i < 5; i++) {
    await worker.evaluate(() => {
      globalThis.__vrcSwIpcEvents = [];
    });
    const page = await browser.newPage();
    const cdp = await page.createCDPSession();
    await cdp.send('Performance.enable');
    const t0 = performance.now();
    await page.goto(`http://127.0.0.1:${PORT}/blank`, { waitUntil: 'load' });
    await new Promise((r) => setTimeout(r, 400));
    const wallMs = performance.now() - t0;
    const metricsRes = await cdp.send('Performance.getMetrics');
    const scriptSec =
      metricsRes.metrics.find((m) => m.name === 'ScriptDuration')?.value ?? 0;
    const hasShadow = await page.evaluate(() =>
      [...document.body.children].some((el) => el.shadowRoot),
    );
    if (hasShadow) shadowHostMounted = true;
    const swEvents = await worker.evaluate(async () => {
      const out = [];
      for (const ev of globalThis.__vrcSwIpcEvents) {
        let resBytes = 0;
        if (ev.type === 'ASSET_LIST' || ev.type === 'ASSET_LIST_META') {
          try {
            const dbs = await indexedDB.databases();
            if (dbs.some((d) => d.name === 'vrc-history')) {
              const assets = await new Promise((resolve) => {
                const req = indexedDB.open('vrc-history');
                req.onsuccess = () => {
                  const db = req.result;
                  if (!db.objectStoreNames.contains('assets')) {
                    db.close();
                    resolve([]);
                    return;
                  }
                  const tx = db.transaction('assets', 'readonly');
                  const all = tx.objectStore('assets').getAll();
                  all.onsuccess = () => {
                    db.close();
                    resolve(all.result ?? []);
                  };
                  all.onerror = () => {
                    db.close();
                    resolve([]);
                  };
                };
                req.onerror = () => resolve([]);
              });
              resBytes = new TextEncoder().encode(JSON.stringify({ ok: true, assets })).length;
            } else {
              resBytes = new TextEncoder().encode(JSON.stringify({ ok: true, assets: [] })).length;
            }
          } catch {
            resBytes = 23;
          }
        }
        out.push({ ...ev, resBytes, totalBytes: ev.reqBytes + resBytes });
      }
      return out;
    });
    lastIdleEvents = swEvents;
    loadSamples.push(wallMs);
    scriptSamples.push(scriptSec * 1000);
    await page.close();
  }

  const idleIpcCount = lastIdleEvents.length;
  const idleIpcBytes = lastIdleEvents.reduce((sum, e) => sum + e.totalBytes, 0);

  return {
    iterations: 5,
    shadowHostMounted,
    idleLoadMs: summarizeMs(loadSamples),
    scriptDurationMs: summarizeMs(scriptSamples),
    idleIpcCount,
    idleIpcBytes,
    ipcMessages: lastIdleEvents,
  };
}

async function measurePhysicsAndBase64(page, phys100DataUrl) {
  const physicsJs = transpileSourceFile('src/utils/imagePhysics.ts');
  const base64Js = transpileSourceFile('src/utils/base64.ts');

  const physicsResult = await page.evaluate(
    async ({ code, dataUrl }) => {
      const exportsObj = {};
      const moduleObj = { exports: exportsObj };
      const fn = new Function(
        'exports',
        'module',
        `${code}\nreturn { exports: module.exports, analyzeLoadedImage: typeof analyzeLoadedImage === 'function' ? analyzeLoadedImage : null };`,
      );
      const mod = fn(exportsObj, moduleObj);

      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = dataUrl;
      });

      const canvas = document.createElement('canvas');
      canvas.width = 100;
      canvas.height = 100;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, 100, 100);
      const cachedImageData = ctx.getImageData(0, 0, 100, 100);

      const runAnalyze = () => {
        if (mod.analyzeLoadedImage) {
          return mod.analyzeLoadedImage(img, 100, 100);
        }
        return mod.exports.analyzeImageAndThumbnail(dataUrl, 100, 100);
      };

      const withCanvasSamples = [];
      for (let i = 0; i < 10; i++) await runAnalyze();
      for (let i = 0; i < 50; i++) {
        const t0 = performance.now();
        await runAnalyze();
        withCanvasSamples.push(performance.now() - t0);
      }

      const origCreate = document.createElement.bind(document);
      const fakeCtx = {
        drawImage() {},
        getImageData() {
          return cachedImageData;
        },
      };
      const fakeCanvas = {
        width: 100,
        height: 100,
        getContext() {
          return fakeCtx;
        },
        toDataURL() {
          return 'data:image/jpeg;base64,';
        },
      };
      document.createElement = (tag) => (tag === 'canvas' ? fakeCanvas : origCreate(tag));
      const pureSamples = [];
      let sampleOut = null;
      try {
        for (let i = 0; i < 10; i++) await runAnalyze();
        for (let i = 0; i < 50; i++) {
          const t0 = performance.now();
          sampleOut = await runAnalyze();
          pureSamples.push(performance.now() - t0);
        }
      } finally {
        document.createElement = origCreate;
      }

      const paletteLen = sampleOut?.palette?.length ?? sampleOut?.physics?.palette?.length ?? 0;
      return { pureSamples, withCanvasSamples, paletteLen };
    },
    { code: physicsJs, dataUrl: phys100DataUrl },
  );

  const base64Result = await page.evaluate(({ code }) => {
    const exportsObj = {};
    const moduleObj = { exports: exportsObj };
    const fn = new Function('exports', 'module', `${code}\nreturn module.exports;`);
    const mod = fn(exportsObj, moduleObj);

    const inputBytes = Math.round(2.3 * 1024 * 1024);
    const buf = new ArrayBuffer(inputBytes);
    const u8 = new Uint8Array(buf);
    for (let i = 0; i < u8.length; i++) u8[i] = (i * 131 + 17) & 255;

    for (let i = 0; i < 3; i++) mod.arrayBufferToBase64(buf);
    const samples = [];
    let outLen = 0;
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const b64 = mod.arrayBufferToBase64(buf);
      outLen = b64.length;
      samples.push(performance.now() - t0);
    }
    return { inputBytes, outputChars: outLen, samples };
  }, { code: base64Js });

  return {
    physicsKmeans100: {
      iterations: 50,
      pureAlgoMs: summarizeMs(physicsResult.pureSamples),
      withCanvasReadbackMs: summarizeMs(physicsResult.withCanvasSamples),
      paletteCount: physicsResult.paletteLen,
    },
    base64Encode2_3MB: {
      inputBytes: base64Result.inputBytes,
      outputChars: base64Result.outputChars,
      iterations: 20,
      latencyMs: summarizeMs(base64Result.samples),
    },
  };
}

async function measureWebp1024Confirm() {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/webp-page`, { waitUntil: 'load' });
  const hooks = await attachIsolatedHooks(page);

  async function runOneConfirm(url) {
    await page.evaluate((nextSrc) => {
      const el = document.getElementById('webp-target');
      el.src = nextSrc;
      return new Promise((r) => {
        if (el.complete) r();
        else {
          el.onload = () => r();
          el.onerror = () => r();
        }
      });
    }, url);
    await hooks.resetIpc();

    const t0 = performance.now();
    await page.evaluate(() => {
      const el = document.getElementById('webp-target');
      const r = el.getBoundingClientRect();
      el.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          altKey: true,
          clientX: Math.round(r.left + r.width / 2),
          clientY: Math.round(r.top + r.height / 2),
        }),
      );
    });

    await page.waitForFunction(
      () =>
        [...document.body.children].some(
          (el) =>
            el.shadowRoot &&
            el.shadowRoot.textContent.includes('HARD FACTS') &&
            el.shadowRoot.textContent.includes('开始 Vision LLM 解构'),
        ),
      { timeout: 30000 },
    );
    const latencyMs = performance.now() - t0;
    const ipc = await hooks.getIpcState();

    await shadowClick(page, '关闭');
    await page.waitForFunction(
      () =>
        ![...document.body.children].some(
          (el) => el.shadowRoot && el.shadowRoot.textContent.includes('HARD FACTS'),
        ),
      { timeout: 5000 },
    );

    const fetchEntry = ipc.logs.find(
      (l) =>
        l.type === 'ANALYZE_IMAGE_URL' ||
        l.type === 'FETCH_IMAGE_BASE64' ||
        l.type === 'PHYSICS_ANALYZE',
    );
    return {
      latencyMs,
      reqBytes: fetchEntry?.reqBytes ?? 0,
      resBytes: fetchEntry?.resBytes ?? 0,
      resMime: fetchEntry?.resMime ?? null,
      totalIpcBytes: ipc.logs.reduce((s, l) => s + l.totalBytes, 0),
    };
  }

  const coldSamples = [];
  let coldSample = null;
  for (let i = 0; i < 5; i++) {
    const res = await runOneConfirm(`http://127.0.0.1:${PORT}/webp-1024.webp?cold=${i}-${Date.now()}`);
    coldSamples.push(res.latencyMs);
    coldSample = res;
  }

  const repeatUrl = `http://127.0.0.1:${PORT}/webp-1024.webp?repeat=fixed`;
  await runOneConfirm(repeatUrl);

  const repeatSamples = [];
  let repeatSample = null;
  for (let i = 0; i < 5; i++) {
    const res = await runOneConfirm(repeatUrl);
    repeatSamples.push(res.latencyMs);
    repeatSample = res;
  }

  await page.close();

  return {
    sourceBytes: serverState.webp1024Buffer.length,
    coldIterations: 5,
    coldLatencyMs: summarizeMs(coldSamples),
    coldIpcBytes: {
      reqBytes: coldSample?.reqBytes ?? 0,
      resBytes: coldSample?.resBytes ?? 0,
      totalBytes: coldSample?.totalIpcBytes ?? 0,
    },
    outputPayloadBytes: coldSample?.resBytes ?? 0,
    outputMimeType: coldSample?.resMime ?? null,
    repeatIterations: 5,
    repeatLatencyMs: summarizeMs(repeatSamples),
    repeatIpcBytes: {
      reqBytes: repeatSample?.reqBytes ?? 0,
      resBytes: repeatSample?.resBytes ?? 0,
      totalBytes: repeatSample?.totalIpcBytes ?? 0,
    },
  };
}

async function measureCrossOriginWebp1024Confirm() {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/webp-page`, { waitUntil: 'load' });
  const hooks = await attachIsolatedHooks(page);

  async function runOneConfirm(url) {
    await page.evaluate((nextSrc) => {
      const el = document.getElementById('webp-target');
      el.src = nextSrc;
      return new Promise((r) => {
        if (el.complete) r();
        else {
          el.onload = () => r();
          el.onerror = () => r();
        }
      });
    }, url);
    await hooks.resetIpc();

    const t0 = performance.now();
    await page.evaluate(() => {
      const el = document.getElementById('webp-target');
      const r = el.getBoundingClientRect();
      el.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          altKey: true,
          clientX: Math.round(r.left + r.width / 2),
          clientY: Math.round(r.top + r.height / 2),
        }),
      );
    });

    await page.waitForFunction(
      () =>
        [...document.body.children].some(
          (el) =>
            el.shadowRoot &&
            el.shadowRoot.textContent.includes('HARD FACTS') &&
            el.shadowRoot.textContent.includes('开始 Vision LLM 解构'),
        ),
      { timeout: 30000 },
    );
    const latencyMs = performance.now() - t0;
    const ipc = await hooks.getIpcState();

    await shadowClick(page, '关闭');
    await page.waitForFunction(
      () =>
        ![...document.body.children].some(
          (el) => el.shadowRoot && el.shadowRoot.textContent.includes('HARD FACTS'),
        ),
      { timeout: 5000 },
    );

    const fetchEntry = ipc.logs.find(
      (l) => l.type === 'ANALYZE_IMAGE_URL' || l.type === 'FETCH_IMAGE_BASE64',
    );
    return {
      latencyMs,
      ipcDurationMs: fetchEntry?.durationMs ?? 0,
      reqBytes: fetchEntry?.reqBytes ?? 0,
      resBytes: fetchEntry?.resBytes ?? 0,
      resMime: fetchEntry?.resMime ?? null,
      totalIpcBytes: ipc.logs.reduce((s, l) => s + l.totalBytes, 0),
    };
  }

  const coldSamples = [];
  let coldSample = null;
  for (let i = 0; i < 5; i++) {
    const res = await runOneConfirm(
      `http://127.0.0.1:${CROSS_PORT}/webp-1024.webp?cold=${i}-${Date.now()}`,
    );
    coldSamples.push(res.latencyMs);
    coldSample = res;
  }

  const repeatUrl = `http://127.0.0.1:${CROSS_PORT}/webp-1024.webp?repeat=fixed`;
  await runOneConfirm(repeatUrl);

  const repeatSamples = [];
  const repeatIpcSamples = [];
  let repeatSample = null;
  for (let i = 0; i < 5; i++) {
    const res = await runOneConfirm(repeatUrl);
    repeatSamples.push(res.latencyMs);
    repeatIpcSamples.push(res.ipcDurationMs);
    repeatSample = res;
  }

  await page.close();

  return {
    sourceBytes: serverState.webp1024Buffer.length,
    coldIterations: 5,
    coldLatencyMs: summarizeMs(coldSamples),
    coldIpcBytes: {
      reqBytes: coldSample?.reqBytes ?? 0,
      resBytes: coldSample?.resBytes ?? 0,
      totalBytes: coldSample?.totalIpcBytes ?? 0,
    },
    outputMimeType: coldSample?.resMime ?? null,
    repeatIterations: 5,
    repeatLatencyMs: summarizeMs(repeatSamples),
    repeatIpcDurationMs: summarizeMs(repeatIpcSamples),
    repeatIpcBytes: {
      reqBytes: repeatSample?.reqBytes ?? 0,
      resBytes: repeatSample?.resBytes ?? 0,
      totalBytes: repeatSample?.totalIpcBytes ?? 0,
    },
  };
}

async function measureHistory60(worker, gen400, thumb) {
  await clearRecordsInWorker(worker);
  const seedInfo = await seedRecordsInWorker(worker, {
    count: 60,
    imagesPerRecord: 2,
    imageDataUrl: gen400,
    thumbDataUrl: thumb,
  });

  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/blank`, { waitUntil: 'load' });
  const hooks = await attachIsolatedHooks(page);
  await hooks.triggerOpenIdle();
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) => el.shadowRoot && el.shadowRoot.textContent.includes('打开历史记录'),
      ),
    { timeout: 10000 },
  );

  const openSamples = [];
  let lastIpc = null;
  let renderedRecords = 0;
  let renderedGeneratedCount = 0;

  for (let i = 0; i < 5; i++) {
    await hooks.resetIpc();
    const t0 = performance.now();
    await shadowClick(page, i === 0 ? '打开历史记录' : '历史');
    await page.waitForFunction(
      () =>
        [...document.body.children].some(
          (el) =>
            el.shadowRoot &&
            el.shadowRoot.textContent.includes('解剖记录 (60)') &&
            !el.shadowRoot.textContent.includes('读取 IndexedDB 中'),
        ),
      { timeout: 30000 },
    );
    const openMs = performance.now() - t0;
    openSamples.push(openMs);

    const ipc = await hooks.getIpcState();
    const listEntry = ipc.logs.find(
      (l) => l.type === 'DB_LIST' || l.type === 'DB_LIST_META' || l.type === 'DB_PAGE',
    );
    if (listEntry) lastIpc = listEntry;

    const counts = await page.evaluate(() => {
      const host = [...document.body.children].find((el) => el.shadowRoot);
      const txt = host?.shadowRoot?.textContent ?? '';
      const mRec = txt.match(/解剖记录\s*\((\d+)\)/);
      const mGen = txt.match(/生成图片\s*\((\d+)\)/);
      return {
        recs: mRec ? Number(mRec[1]) : 0,
        gens: mGen ? Number(mGen[1]) : 0,
      };
    });
    renderedRecords = counts.recs;
    renderedGeneratedCount = counts.gens;

    await page.evaluate(() => {
      const host = [...document.body.children].find((el) => el.shadowRoot);
      const btns = [...(host?.shadowRoot?.querySelectorAll('button') ?? [])];
      const closeDrawer = btns.find((b) => b.getAttribute('aria-label') === '关闭');
      closeDrawer?.click();
    });
    await page.waitForFunction(
      () =>
        ![...document.body.children].some(
          (el) => el.shadowRoot && el.shadowRoot.textContent.includes('HISTORY ·'),
        ),
      { timeout: 5000 },
    );
  }

  await page.close();

  return {
    seededRecords: seedInfo.total,
    imagesPerRecord: seedInfo.imgCount,
    generatedImageBytes: gen400.length,
    totalDbPayloadBytes: seedInfo.approxBytes,
    iterations: 5,
    openLatencyMs: summarizeMs(openSamples),
    ipcBytes: {
      reqBytes: lastIpc?.reqBytes ?? 0,
      resBytes: lastIpc?.resBytes ?? 0,
      totalBytes: lastIpc?.totalBytes ?? 0,
    },
    renderedRecords,
    renderedGeneratedCount,
  };
}

async function measureHistory500x20(worker, gen14, thumb) {
  await clearRecordsInWorker(worker);
  const seedInfo = await seedRecordsInWorker(worker, {
    count: 500,
    imagesPerRecord: 20,
    imageDataUrl: gen14,
    thumbDataUrl: thumb,
  });

  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/blank`, { waitUntil: 'load' });
  const hooks = await attachIsolatedHooks(page);
  await hooks.triggerOpenIdle();
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) => el.shadowRoot && el.shadowRoot.textContent.includes('打开历史记录'),
      ),
    { timeout: 10000 },
  );

  await hooks.resetIpc();
  const t0 = performance.now();
  await shadowClick(page, '打开历史记录');

  let settled = false;
  try {
    await page.waitForFunction(
      () =>
        [...document.body.children].some(
          (el) =>
            el.shadowRoot &&
            el.shadowRoot.textContent.includes('HISTORY ·') &&
            !el.shadowRoot.textContent.includes('读取 IndexedDB 中'),
        ),
      { timeout: 25000 },
    );
    settled = true;
  } catch {
    settled = false;
  }
  const openLatencyMs = Math.round((performance.now() - t0) * 100) / 100;

  const ipc = await hooks.getIpcState();
  const listEntry = ipc.logs.find(
    (l) => l.type === 'DB_LIST' || l.type === 'DB_LIST_META' || l.type === 'DB_PAGE',
  );

  const renderedRecords = await page.evaluate(() => {
    const host = [...document.body.children].find((el) => el.shadowRoot);
    const txt = host?.shadowRoot?.textContent ?? '';
    const mRec = txt.match(/解剖记录\s*\((\d+)\)/);
    return mRec ? Number(mRec[1]) : 0;
  });

  const ipcError = listEntry?.error ?? null;
  const ipcLimitExceeded =
    Boolean(ipcError) || !settled || listEntry?.ok === false || renderedRecords === 0;

  await page.close();
  await clearRecordsInWorker(worker);

  return {
    seededRecords: seedInfo.total,
    imagesPerRecord: seedInfo.imgCount,
    generatedImageBytes: gen14.length,
    totalDbPayloadBytes: seedInfo.approxBytes,
    openLatencyMs,
    settled,
    ipcBytes: listEntry
      ? {
          reqBytes: listEntry.reqBytes,
          resBytes: listEntry.resBytes,
          totalBytes: listEntry.totalBytes,
        }
      : null,
    renderedRecords,
    ipcLimitExceeded,
    ipcError,
    status: ipcLimitExceeded ? 'ipc_limit_hit' : 'ok',
  };
}

async function measureImageGenAndSseCompile(worker) {
  await worker.evaluate(
    async (baseUrl) => {
      await chrome.storage.local.set({
        vrc_settings: {
          baseUrl: `${baseUrl}/v1`,
          apiKey: 'sk-perf-bench',
          model: 'qwen-vl-max',
          triggerMode: 'both',
          imageGenBaseUrl: `${baseUrl}/openrouter/v1`,
          imageGenApiKey: 'sk-perf-img',
          imageGenModel: 'gpt-image-mock',
        },
      });
    },
    `http://127.0.0.1:${PORT}`,
  );

  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/target`, { waitUntil: 'load' });
  const hooks = await attachIsolatedHooks(page);

  await page.waitForFunction(
    () => {
      const img = document.getElementById('target');
      return Boolean(img && img.complete && img.naturalWidth > 0);
    },
    { timeout: 10000 },
  );

  const img = await page.$('#target');
  const box = await img.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 3 });
  await page.evaluate(
    (x, y) => {
      const el = document.getElementById('target');
      el.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          altKey: true,
          clientX: x,
          clientY: y,
        }),
      );
    },
    Math.round(box.x + box.width / 2),
    Math.round(box.y + box.height / 2),
  );
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) => el.shadowRoot && el.shadowRoot.textContent.includes('提取人物资产图'),
      ),
    { timeout: 15000 },
  );

  const waitExtractBtnIdle = () =>
    page.waitForFunction(
      () =>
        [...document.body.children].some(
          (el) =>
            el.shadowRoot &&
            [...el.shadowRoot.querySelectorAll('button')].some(
              (b) => (b.textContent ?? '').includes('提取人物资产图') && !b.disabled,
            ),
        ),
      { timeout: 15000 },
    );

  resetOpenRouterLog();
  const c1Start = performance.now();
  await shadowClick(page, '提取人物资产图');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          el.shadowRoot.textContent.includes('人物资产图已存入全局资产库'),
      ),
    { timeout: 15000 },
  );
  await waitExtractBtnIdle();
  const call1LatencyMs = Math.round((performance.now() - c1Start) * 100) / 100;
  const call1Reqs = [...serverState.openRouterRequests];

  resetOpenRouterLog();
  const c2Start = performance.now();
  await shadowClick(page, '提取人物资产图');
  await waitExtractBtnIdle();
  const call2LatencyMs = Math.round((performance.now() - c2Start) * 100) / 100;
  const call2Reqs = [...serverState.openRouterRequests];

  resetSseLog();
  await hooks.resetIpc();
  await page.evaluate(() => {
    const host = [...document.body.children].find((el) => el.shadowRoot);
    globalThis.__vrcDomMutationBatches = 0;
    globalThis.__vrcDomMutationRecords = 0;
    const obs = new MutationObserver((mutations) => {
      globalThis.__vrcDomMutationBatches += 1;
      globalThis.__vrcDomMutationRecords += mutations.length;
    });
    obs.observe(host.shadowRoot, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    globalThis.__vrcDomObs = obs;
  });

  const compileStart = performance.now();
  await shadowClick(page, '开始 Vision LLM 解构');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          el.shadowRoot.textContent.includes('JSON PROMPT') &&
          el.shadowRoot.textContent.includes('SHORT PROMPT'),
      ),
    { timeout: 30000 },
  );
  const compileLatencyMs = Math.round((performance.now() - compileStart) * 100) / 100;

  const domStats = await page.evaluate(() => {
    globalThis.__vrcDomObs?.disconnect();
    return {
      shadowDomRenderCount: globalThis.__vrcDomMutationBatches ?? 0,
      shadowDomMutationRecords: globalThis.__vrcDomMutationRecords ?? 0,
    };
  });
  const ipcAfterCompile = await hooks.getIpcState();

  await page.close();

  return {
    imageGenOpenRouter: {
      call1HttpRequests: call1Reqs.length,
      call2HttpRequests: call2Reqs.length,
      totalHttpRequests: call1Reqs.length + call2Reqs.length,
      call1UploadBytes: call1Reqs.reduce((s, r) => s + r.uploadBytes, 0),
      call2UploadBytes: call2Reqs.reduce((s, r) => s + r.uploadBytes, 0),
      call1LatencyMs,
      call2LatencyMs,
      call1Endpoints: call1Reqs.map((r) => `${r.endpoint} (${r.status})`),
      call2Endpoints: call2Reqs.map((r) => `${r.endpoint} (${r.status})`),
    },
    sseCompile: {
      chunksSent: serverState.sseChunksSent,
      httpRequests: serverState.sseRequests,
      portProgressMessages: ipcAfterCompile.portProgressCount,
      shadowDomRenderCount: domStats.shadowDomRenderCount,
      shadowDomMutationRecords: domStats.shadowDomMutationRecords,
      compileLatencyMs,
    },
  };
}

function printSummary(report, prevBaseline) {
  console.log('\n==================== VRC PERF BENCHMARK ====================');
  console.log(`Browser : ${report.meta.executablePath}`);
  console.log(`Bundle  : JS ${formatBytes(report.bundle.contentJsBytes)} + CSS ${formatBytes(report.bundle.contentCssBytes)} = ${formatBytes(report.bundle.contentTotalBytes)} (SW ${formatBytes(report.bundle.backgroundJsBytes)})`);
  console.log(
    `Idle    : shadowHost=${report.idle.shadowHostMounted} | load P50=${report.idle.idleLoadMs.p50}ms P95=${report.idle.idleLoadMs.p95}ms | script P50=${report.idle.scriptDurationMs.p50}ms | IPC=${report.idle.idleIpcCount} msgs (${formatBytes(report.idle.idleIpcBytes)})`,
  );
  console.log(
    `WebP1024: src=${formatBytes(report.webp1024Confirm.sourceBytes)} | cold P50=${report.webp1024Confirm.coldLatencyMs.p50}ms P95=${report.webp1024Confirm.coldLatencyMs.p95}ms IPC=${formatBytes(report.webp1024Confirm.coldIpcBytes.totalBytes)} (${report.webp1024Confirm.outputMimeType ?? 'n/a'}) | repeat P50=${report.webp1024Confirm.repeatLatencyMs.p50}ms P95=${report.webp1024Confirm.repeatLatencyMs.p95}ms`,
  );
  if (report.webp1024CrossOriginConfirm) {
    console.log(
      `CrossWebP: cold P50=${report.webp1024CrossOriginConfirm.coldLatencyMs.p50}ms IPC=${formatBytes(report.webp1024CrossOriginConfirm.coldIpcBytes.totalBytes)} | repeat P50=${report.webp1024CrossOriginConfirm.repeatLatencyMs.p50}ms (IPC P50=${report.webp1024CrossOriginConfirm.repeatIpcDurationMs.p50}ms)`,
    );
  }
  console.log(
    `KMeans  : pure P50=${report.physicsKmeans100.pureAlgoMs.p50}ms P95=${report.physicsKmeans100.pureAlgoMs.p95}ms | w/canvas P50=${report.physicsKmeans100.withCanvasReadbackMs.p50}ms P95=${report.physicsKmeans100.withCanvasReadbackMs.p95}ms`,
  );
  console.log(
    `Base64  : 2.3MB P50=${report.base64Encode2_3MB.latencyMs.p50}ms P95=${report.base64Encode2_3MB.latencyMs.p95}ms`,
  );
  console.log(
    `Hist60  : open P50=${report.history60.openLatencyMs.p50}ms P95=${report.history60.openLatencyMs.p95}ms | IPC=${formatBytes(report.history60.ipcBytes.totalBytes)} | rendered=${report.history60.renderedRecords} recs / ${report.history60.renderedGeneratedCount} gens`,
  );
  console.log(
    `Hist500 : status=${report.history500x20.status} | ipcLimitExceeded=${report.history500x20.ipcLimitExceeded} | open=${report.history500x20.openLatencyMs}ms | rendered=${report.history500x20.renderedRecords} | db=${formatBytes(report.history500x20.totalDbPayloadBytes)}${report.history500x20.ipcError ? ` | err="${report.history500x20.ipcError}"` : ''}`,
  );
  console.log(
    `ImgGenOR: call1=${report.imageGenOpenRouter.call1HttpRequests} reqs (${formatBytes(report.imageGenOpenRouter.call1UploadBytes)}) | call2=${report.imageGenOpenRouter.call2HttpRequests} reqs (${formatBytes(report.imageGenOpenRouter.call2UploadBytes)}) | total=${report.imageGenOpenRouter.totalHttpRequests} reqs`,
  );
  console.log(
    `SSE     : chunks=${report.sseCompile.chunksSent} | httpReqs=${report.sseCompile.httpRequests} | portMsgs=${report.sseCompile.portProgressMessages} | domRenders=${report.sseCompile.shadowDomRenderCount} | latency=${report.sseCompile.compileLatencyMs}ms`,
  );
  if (prevBaseline) {
    console.log('--- Delta vs baseline-perf.json ---');
    console.log(
      `Bundle  : ${formatBytes(prevBaseline.bundle.contentTotalBytes)} -> ${formatBytes(report.bundle.contentTotalBytes)}`,
    );
    console.log(
      `Hist60  : ${prevBaseline.history60.openLatencyMs.p50}ms -> ${report.history60.openLatencyMs.p50}ms`,
    );
    console.log(
      `WebP1024: cold ${prevBaseline.webp1024Confirm.coldLatencyMs.p50}ms -> ${report.webp1024Confirm.coldLatencyMs.p50}ms`,
    );
    console.log(
      `KMeans  : ${prevBaseline.physicsKmeans100.pureAlgoMs.p50}ms -> ${report.physicsKmeans100.pureAlgoMs.p50}ms`,
    );
    console.log(
      `Base64  : ${prevBaseline.base64Encode2_3MB.latencyMs.p50}ms -> ${report.base64Encode2_3MB.latencyMs.p50}ms`,
    );
  }
  console.log('============================================================\n');
}

let report;
try {
  const swTarget = await browser.waitForTarget(
    (t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'),
    { timeout: 20000 },
  );
  const worker = await swTarget.worker();

  const bundle = measureBundle();
  const idle = await measureBlankIdle(worker);

  const assetPage = await browser.newPage();
  await assetPage.goto(`http://127.0.0.1:${PORT}/blank`, { waitUntil: 'load' });
  const assets = await generateAssetsInBrowser(assetPage);
  serverState.webp1024Buffer = Buffer.from(assets.webpBytes);

  const micro = await measurePhysicsAndBase64(assetPage, assets.phys100);
  await assetPage.close();

  const webp1024Confirm = await measureWebp1024Confirm();
  const webp1024CrossOriginConfirm = await measureCrossOriginWebp1024Confirm();
  const history60 = await measureHistory60(worker, assets.gen400, assets.thumb);
  const history500x20 = await measureHistory500x20(worker, assets.gen18, assets.thumb);
  const netFlows = await measureImageGenAndSseCompile(worker);

  report = {
    meta: {
      timestamp: new Date().toISOString(),
      executablePath,
    },
    bundle,
    idle,
    webp1024Confirm,
    webp1024CrossOriginConfirm,
    physicsKmeans100: micro.physicsKmeans100,
    base64Encode2_3MB: micro.base64Encode2_3MB,
    history60,
    history500x20,
    imageGenOpenRouter: netFlows.imageGenOpenRouter,
    sseCompile: netFlows.sseCompile,
  };

  fs.mkdirSync(scratchDir, { recursive: true });
  const hadBaseline = fs.existsSync(baselinePath);
  const prevBaseline = hadBaseline ? JSON.parse(fs.readFileSync(baselinePath, 'utf8')) : null;

  fs.writeFileSync(latestPath, JSON.stringify(report, null, 2));
  if (!hadBaseline || saveBaselineFlag) {
    fs.writeFileSync(baselinePath, JSON.stringify(report, null, 2));
  }
  if (customOutPath) {
    fs.mkdirSync(path.dirname(customOutPath), { recursive: true });
    fs.writeFileSync(customOutPath, JSON.stringify(report, null, 2));
  }

  printSummary(report, hadBaseline && !saveBaselineFlag ? prevBaseline : null);
  console.log(`JSON report saved -> ${path.relative(proj, latestPath)}`);
  if (!hadBaseline || saveBaselineFlag) {
    console.log(`Baseline saved    -> ${path.relative(proj, baselinePath)}`);
  }
} finally {
  await browser.close();
  server.close();
  crossServer.close();
  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
  } catch {
  }
}
