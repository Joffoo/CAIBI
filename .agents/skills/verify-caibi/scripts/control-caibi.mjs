import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..', '..', '..', '..');
const DIST_DIR = path.join(REPO_ROOT, '.output', 'chrome-mv3');
const FIXTURE_IMAGE = path.join(REPO_ROOT, 'test', 'fixtures', 'test-image.jpg');
const RUNS_ROOT = path.join(os.tmpdir(), 'verify-caibi', 'runs');
const DEFAULT_EVIDENCE_ROOT = path.join(REPO_ROOT, '.scratch', 'verify-caibi', 'evidence');

const TINY_GIF_B64 = 'R0lGODlhAQABAAAAACw=';

const MOCK_COMPILED_RESULT = {
  category: '瑞士平面海报 · Verify',
  tags: ['Swiss-Grid', 'Brutalist'],
  json_prompt: {
    subject: '黑白几何方块构成的非对称视觉中心',
    style_medium: '瑞士国际主义平面海报设计，高反差粗体排版质感',
    composition_camera: '12 栏非对称网格，居中偏左视觉锚点',
    lighting_atmosphere: '均匀平面印刷感，极简冷峻秩序',
    color_palette: '主色纯黑与米白，点缀高饱和朱红',
    details_texture: '微粗糙胶版印刷纸纹，锐利矢量边缘',
  },
  short_prompt:
    '瑞士国际主义平面海报，几何方块非对称视觉中心，12栏非对称网格，极简黑白米白配色配朱红点缀，胶版印刷纸纹，锐利边缘',
};

function sanitizeRunId(raw) {
  const cleaned = String(raw ?? 'default').trim().replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!cleaned) throw new Error('Invalid --run-id');
  return cleaned;
}

function getRunPaths(runId) {
  const safeId = sanitizeRunId(runId);
  const runDir = path.join(RUNS_ROOT, safeId);
  return {
    runId: safeId,
    runDir,
    profileDir: path.join(runDir, 'profile'),
    stateFile: path.join(runDir, 'state.json'),
    errorFile: path.join(runDir, 'error.json'),
    logFile: path.join(runDir, 'daemon.log'),
    evidenceDir: path.join(DEFAULT_EVIDENCE_ROOT, safeId),
  };
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { command: positional[0] ?? 'help', positional: positional.slice(1), flags };
}

function findChromeExecutable() {
  const envPath = process.env.CHROME_PATH;
  const candidates = [
    envPath,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : '',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('Chrome/Edge executable not found; set CHROME_PATH');
  return found;
}

function computeBuildFingerprint() {
  const manifestPath = path.join(DIST_DIR, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error('Missing .output/chrome-mv3/manifest.json; run "npm run build" first');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const fileSet = new Set(['manifest.json']);
  if (manifest.background?.service_worker) {
    fileSet.add(manifest.background.service_worker);
  }
  for (const cs of manifest.content_scripts ?? []) {
    for (const f of cs.js ?? []) fileSet.add(f);
    for (const f of cs.css ?? []) fileSet.add(f);
  }
  for (const war of manifest.web_accessible_resources ?? []) {
    for (const f of war.resources ?? []) fileSet.add(f);
  }
  const files = [...fileSet].sort();
  const hash = crypto.createHash('sha256');
  const manifestVersion = manifest.version ?? '';
  for (const rel of files) {
    const full = path.join(DIST_DIR, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Incomplete extension build: missing ${rel}; run "npm run build" first`);
    }
    const buf = fs.readFileSync(full);
    hash.update(rel);
    hash.update(buf);
  }
  return {
    hash: hash.digest('hex').slice(0, 16),
    version: manifestVersion,
    distDir: DIST_DIR,
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readState(runId) {
  const paths = getRunPaths(runId);
  if (!fs.existsSync(paths.stateFile)) {
    throw new Error(`No active verification run "${paths.runId}" (missing ${paths.stateFile})`);
  }
  return { paths, state: JSON.parse(fs.readFileSync(paths.stateFile, 'utf8')) };
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readRequestBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => resolve(raw));
  });
}

async function getLiveWorker(browser, extensionId) {
  const match = (t) =>
    t.type() === 'service_worker' && t.url().startsWith(`chrome-extension://${extensionId}/`);
  let swTarget = browser.targets().find(match) ?? null;
  if (!swTarget) {
    swTarget = await browser.waitForTarget(match, { timeout: 2000 }).catch(() => null);
  }
  if (!swTarget) return null;
  try {
    return await swTarget.worker();
  } catch {
    return null;
  }
}

async function readRuntimeState(worker, stats) {
  const settingsRaw = worker
    ? await worker.evaluate(async () => {
        const stored = await chrome.storage.local.get('vrc_settings');
        return stored?.vrc_settings ?? null;
      })
    : null;

  const settings = settingsRaw
    ? {
        baseUrl: settingsRaw.baseUrl ?? '',
        hasApiKey: Boolean(String(settingsRaw.apiKey ?? '').trim()),
        model: settingsRaw.model ?? '',
        imageGenBaseUrl: settingsRaw.imageGenBaseUrl ?? '',
        hasImageGenApiKey: Boolean(String(settingsRaw.imageGenApiKey ?? '').trim()),
        imageGenModel: settingsRaw.imageGenModel ?? '',
        triggerMode: settingsRaw.triggerMode ?? 'shortcut',
      }
    : null;

  const idb = worker
    ? await worker.evaluate(async () => {
        const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : null;
        if (dbs && !dbs.some((d) => d.name === 'vrc-history')) {
          return { exists: false, recordCount: 0, assetCount: 0, records: [], assets: [] };
        }
        return await new Promise((resolve) => {
          let createdDuringProbe = false;
          const req = indexedDB.open('vrc-history');
          req.onupgradeneeded = () => {
            createdDuringProbe = true;
            req.transaction?.abort();
          };
          req.onerror = () => {
            resolve({ exists: false, recordCount: 0, assetCount: 0, records: [], assets: [] });
          };
          req.onsuccess = () => {
            const db = req.result;
            if (createdDuringProbe) {
              db.close();
              resolve({ exists: false, recordCount: 0, assetCount: 0, records: [], assets: [] });
              return;
            }
            const storeNames = [...db.objectStoreNames];
            const readAll = (name) =>
              new Promise((done) => {
                if (!storeNames.includes(name)) return done([]);
                const tx = db.transaction(name, 'readonly');
                const r = tx.objectStore(name).getAll();
                r.onsuccess = () => done(r.result ?? []);
                r.onerror = () => done([]);
              });
            Promise.all([readAll('records'), readAll('assets')]).then(([records, assets]) => {
              db.close();
              resolve({
                exists: true,
                stores: storeNames,
                recordCount: records.length,
                assetCount: assets.length,
                records: records
                  .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
                  .map((r) => ({
                    id: r.id,
                    createdAt: r.createdAt,
                    category: r.result?.category ?? null,
                    aspectRatio: r.physics?.aspectRatio ?? null,
                    hasResult: Boolean(r.result),
                    generatedCount: Array.isArray(r.generatedImages) ? r.generatedImages.length : 0,
                    generatedSources: Array.isArray(r.generatedImages)
                      ? r.generatedImages.map((g) => g.source)
                      : [],
                  })),
                assets: assets
                  .sort(
                    (a, b) =>
                      (a.sortOrder ?? 1e15) - (b.sortOrder ?? 1e15) ||
                      (b.createdAt ?? 0) - (a.createdAt ?? 0),
                  )
                  .map((a) => ({
                    id: a.id,
                    name: a.name,
                    starred: Boolean(a.starred),
                    sortOrder: a.sortOrder ?? null,
                    createdAt: a.createdAt,
                  })),
              });
            });
          };
        });
      })
    : null;

  return { settings, idb, mockStats: stats };
}

async function executeDaemonCommand(ctx, command, flags) {
  const { state, browser, page, stats, resetStats } = ctx;
  const worker = await getLiveWorker(browser, state.extensionId);

  if (command === 'doctor') {
    const domCheck = await page.evaluate(() => {
      const img = document.getElementById('target');
      const host =
        document.querySelector('vrc-hud') ?? [...document.body.children].find((el) => el.shadowRoot);
      return {
        targetImageLoaded: Boolean(img && img.complete && img.naturalWidth > 0),
        shadowHudMounted: Boolean(host?.shadowRoot),
        pageUrl: location.href,
      };
    });
    let workerResponsive = false;
    if (worker) {
      workerResponsive = await worker
        .evaluate(() => typeof chrome?.runtime?.id === 'string')
        .catch(() => false);
    }
    const runtime = await readRuntimeState(workerResponsive ? worker : null, stats);
    return {
      runId: state.runId,
      daemonPid: process.pid,
      browserConnected: browser.connected,
      serviceWorkerActive: workerResponsive,
      targetImageLoaded: domCheck.targetImageLoaded,
      shadowHudMounted: domCheck.shadowHudMounted,
      pageUrl: domCheck.pageUrl,
      runtime,
    };
  }

  if (command === 'trigger') {
    const mode = String(flags.mode ?? 'alt-rightclick');
    const img = await page.$('#target');
    if (!img) throw new Error('Target image #target not found');
    const box = await img.boundingBox();
    if (!box) throw new Error('Target image #target has no bounding box');
    const cx = Math.round(box.x + box.width / 2);
    const cy = Math.round(box.y + box.height / 2);

    if (mode === 'alt-rightclick') {
      await page.mouse.move(cx, cy, { steps: 6 });
      await sleep(150);
      await page.evaluate(
        (x, y) => {
          const el = document.getElementById('target');
          el?.dispatchEvent(
            new MouseEvent('contextmenu', {
              bubbles: true,
              cancelable: true,
              altKey: true,
              clientX: x,
              clientY: y,
            }),
          );
        },
        cx,
        cy,
      );
      return { ok: true, mode };
    }

    if (mode === 'alt-q') {
      await page.mouse.move(cx, cy, { steps: 4 });
      await sleep(150);
      await page.keyboard.down('Alt');
      await page.keyboard.press('KeyQ');
      await page.keyboard.up('Alt');
      return { ok: true, mode };
    }

    if (mode === 'badge') {
      await page.mouse.move(5, 5);
      await sleep(250);
      await page.mouse.move(cx, cy, { steps: 4 });
      await page.waitForFunction(
        () => [...document.body.children].some((el) => el.textContent === '[+]'),
        { timeout: 5000 },
      );
      await page.evaluate(() => {
        const b = [...document.body.children].find((el) => el.textContent === '[+]');
        b?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      });
      return { ok: true, mode };
    }

    if (mode === 'open-workbench') {
      if (!worker) throw new Error('Service Worker unavailable');
      await page.mouse.move(5, 5);
      await sleep(100);
      const sent = await worker.evaluate(async () => {
        const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const tabId = tabs[0]?.id;
        if (!tabId) return false;
        await chrome.tabs.sendMessage(tabId, { type: 'OPEN_HUD' });
        return true;
      });
      if (!sent) throw new Error('Failed to deliver OPEN_HUD message to active tab');
      return {
        ok: true,
        mode,
        standIn: 'runtime-message-for-chrome-toolbar-action',
      };
    }

    throw new Error(
      `Unsupported trigger mode "${mode}" (use alt-rightclick | alt-q | badge | open-workbench)`,
    );
  }

  if (command === 'click') {
    const query = typeof flags.text === 'string' ? flags.text : '';
    const cardTitle = typeof flags['card-title'] === 'string' ? flags['card-title'] : '';
    if (!query && !cardTitle) throw new Error('Pass --text <query> or --card-title <substr>');
    const exact = Boolean(flags.exact);
    const useLast = Boolean(flags.last);
    const index = flags.index !== undefined ? Number(flags.index) : 0;

    const res = await page.evaluate(
      ({ q, cTitle, isExact, idx, pickLast }) => {
        const host =
          document.querySelector('vrc-hud') ?? [...document.body.children].find((el) => el.shadowRoot);
        const root = host?.shadowRoot;
        if (!root) return { ok: false, error: 'Shadow root not found' };

        if (cTitle) {
          const cards = [...root.querySelectorAll('[title]')].filter((el) =>
            isExact ? el.title === cTitle : el.title.includes(cTitle),
          );
          const picked = pickLast ? cards[cards.length - 1] : cards[idx];
          if (!picked) {
            return { ok: false, error: `No card matching title "${cTitle}"`, matchCount: cards.length };
          }
          picked.click();
          return { ok: true, matchCount: cards.length, title: picked.title, tag: picked.tagName };
        }

        const btns = [...root.querySelectorAll('button')];
        const matches = btns.filter((b) => {
          const txt = (b.textContent ?? '').trim();
          const title = (b.title ?? '').trim();
          const aria = (b.getAttribute('aria-label') ?? '').trim();
          if (isExact) return txt === q || title === q || aria === q;
          return txt.includes(q) || title.includes(q) || aria.includes(q);
        });
        const btn = pickLast ? matches[matches.length - 1] : matches[idx];
        if (!btn) {
          return {
            ok: false,
            error: `No button matching "${q}"`,
            available: btns.map((b) => ({
              text: (b.textContent ?? '').trim(),
              title: b.title || undefined,
              disabled: b.disabled,
            })),
          };
        }
        if (btn.disabled) {
          return { ok: false, error: `Matched button "${(btn.textContent ?? '').trim()}" is disabled` };
        }
        btn.click();
        return {
          ok: true,
          matchCount: matches.length,
          text: (btn.textContent ?? '').trim(),
          title: btn.title || null,
        };
      },
      { q: query, cTitle: cardTitle, isExact: exact, idx: index, pickLast: useLast },
    );
    if (!res.ok) throw new Error(JSON.stringify(res));
    return res;
  }

  if (command === 'fill') {
    const placeholder = typeof flags.placeholder === 'string' ? flags.placeholder : '';
    const textarea = Boolean(flags.textarea);
    const inputOnly = Boolean(flags.input);
    const index = flags.index !== undefined ? Number(flags.index) : 0;
    const value = flags.value !== undefined ? String(flags.value) : '';
    if (!placeholder && !textarea && !inputOnly) {
      throw new Error('Pass --placeholder <substr>, --textarea, or --input');
    }

    const res = await page.evaluate(
      ({ ph, isTextarea, isInputOnly, idx, val }) => {
        const host =
          document.querySelector('vrc-hud') ?? [...document.body.children].find((el) => el.shadowRoot);
        const root = host?.shadowRoot;
        if (!root) return { ok: false, error: 'Shadow root not found' };
        const selector = isTextarea ? 'textarea' : isInputOnly ? 'input' : 'input, textarea';
        const els = [...root.querySelectorAll(selector)].filter((el) => {
          if (el.tagName === 'INPUT' && el.type === 'file') return false;
          if (!ph) return true;
          return (el.placeholder ?? '').includes(ph);
        });
        const target = els[idx];
        if (!target) {
          return {
            ok: false,
            error: `No editable field found (placeholder="${ph}", textarea=${isTextarea}, index=${idx})`,
            matchCount: els.length,
          };
        }
        const proto =
          target.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        setter?.call(target, val);
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag: target.tagName, placeholder: target.placeholder ?? '', matchCount: els.length };
      },
      { ph: placeholder, isTextarea: textarea, isInputOnly: inputOnly, idx: index, val: value },
    );
    if (!res.ok) throw new Error(JSON.stringify(res));
    return res;
  }

  if (command === 'select') {
    const value = String(flags.value ?? '');
    const index = flags.index !== undefined ? Number(flags.index) : 0;
    if (!value) throw new Error('Pass --value <option-value>');
    const res = await page.evaluate(
      ({ val, idx }) => {
        const host =
          document.querySelector('vrc-hud') ?? [...document.body.children].find((el) => el.shadowRoot);
        const root = host?.shadowRoot;
        if (!root) return { ok: false, error: 'Shadow root not found' };
        const selects = [...root.querySelectorAll('select')];
        const sel = selects[idx];
        if (!sel) return { ok: false, error: `No <select> at index ${idx}`, matchCount: selects.length };
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
        setter?.call(sel, val);
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, value: sel.value, matchCount: selects.length };
      },
      { val: value, idx: index },
    );
    if (!res.ok) throw new Error(JSON.stringify(res));
    return res;
  }

  if (command === 'upload') {
    const filePath = path.resolve(REPO_ROOT, String(flags.file ?? ''));
    const index = flags.index !== undefined ? Number(flags.index) : 0;
    if (!flags.file || !fs.existsSync(filePath)) {
      throw new Error(`Upload file not found: ${filePath}`);
    }
    const handle = await page.evaluateHandle((idx) => {
      const host =
        document.querySelector('vrc-hud') ?? [...document.body.children].find((el) => el.shadowRoot);
      const inputs = [...(host?.shadowRoot?.querySelectorAll('input[type="file"]') ?? [])];
      return inputs[idx] ?? null;
    }, index);
    const elem = handle.asElement();
    if (!elem) throw new Error(`No file input found at index ${index} inside Shadow DOM`);
    await elem.uploadFile(filePath);
    await handle.dispose();
    return { ok: true, file: filePath, index };
  }

  if (command === 'press') {
    const key = String(flags.key ?? '');
    if (!key) throw new Error('Pass --key <KeyName>');
    await page.keyboard.press(key);
    return { ok: true, key };
  }

  if (command === 'wait') {
    const text = String(flags.text ?? '');
    if (!text) throw new Error('Pass --text <substring>');
    const absent = Boolean(flags.absent);
    const timeout = flags.timeout !== undefined ? Number(flags.timeout) : 15_000;
    await page.waitForFunction(
      (needle, wantAbsent) => {
        const host =
          document.querySelector('vrc-hud') ?? [...document.body.children].find((el) => el.shadowRoot);
        const root = host?.shadowRoot;
        const container = root?.getElementById('vrc-hud-container');
        const content = container
          ? (container.textContent ?? '')
          : [...(root?.children ?? [])]
              .filter((el) => el.tagName !== 'STYLE' && el.tagName !== 'LINK')
              .map((el) => el.textContent ?? '')
              .join(' ');
        return wantAbsent ? !content.includes(needle) : content.includes(needle);
      },
      { timeout },
      text,
      absent,
    );
    return { ok: true, text, absent };
  }

  if (command === 'reload') {
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(
      () => {
        const img = document.getElementById('target');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      },
      { timeout: 15_000 },
    );
    const shadowHudMounted = await page.evaluate(() =>
      Boolean(document.querySelector('vrc-hud')?.shadowRoot) ||
      [...document.body.children].some((el) => el.shadowRoot),
    );
    return { ok: true, reloaded: true, shadowHudMounted, url: page.url() };
  }

  if (command === 'snapshot') {
    const data = await page.evaluate(() => {
      const host =
        document.querySelector('vrc-hud') ?? [...document.body.children].find((el) => el.shadowRoot);
      const root = host?.shadowRoot;
      const container = root?.getElementById('vrc-hud-container');
      const rawText = container
        ? (container.textContent ?? '')
        : [...(root?.children ?? [])]
            .filter((el) => el.tagName !== 'STYLE' && el.tagName !== 'LINK')
            .map((el) => el.textContent ?? '')
            .join(' ');
      const text = rawText.replace(/\s+/g, ' ').trim();
      const buttons = [...(root?.querySelectorAll('button') ?? [])].map((b) => ({
        text: (b.textContent ?? '').trim(),
        title: b.title || undefined,
        ariaLabel: b.getAttribute('aria-label') || undefined,
        disabled: b.disabled || undefined,
      }));
      const inputs = [...(root?.querySelectorAll('input, textarea') ?? [])].map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.tagName === 'INPUT' ? el.type : undefined,
        placeholder: el.placeholder || undefined,
        value: el.type === 'password' ? (el.value ? '[REDACTED]' : '') : el.value,
      }));
      const selects = [...(root?.querySelectorAll('select') ?? [])].map((sel) => ({
        value: sel.value,
        options: [...sel.options].map((o) => o.value),
      }));
      return {
        pageUrl: location.href,
        hudVisible: text.length > 0,
        text,
        buttons,
        inputs,
        selects,
      };
    });
    const snapshot = {
      capturedAt: new Date().toISOString(),
      runId: state.runId,
      extensionId: state.extensionId,
      buildHash: state.build.hash,
      ...data,
    };
    if (typeof flags.out === 'string') {
      const outPath = path.resolve(REPO_ROOT, flags.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2), 'utf8');
      return {
        ok: true,
        out: outPath,
        hudVisible: snapshot.hudVisible,
        buttonCount: snapshot.buttons.length,
        textLength: snapshot.text.length,
      };
    }
    return snapshot;
  }

  if (command === 'screenshot') {
    if (typeof flags.out !== 'string') throw new Error('Pass --out <path.png>');
    const outPath = path.resolve(REPO_ROOT, flags.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    await page.screenshot({ path: outPath });
    return { ok: true, out: outPath, bytes: fs.statSync(outPath).size };
  }

  if (command === 'inspect-state') {
    const runtime = await readRuntimeState(worker, stats);
    const report = {
      capturedAt: new Date().toISOString(),
      runId: state.runId,
      extensionId: state.extensionId,
      serverUrl: state.serverUrl,
      ...runtime,
    };
    if (typeof flags.out === 'string') {
      const outPath = path.resolve(REPO_ROOT, flags.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
      return {
        ok: true,
        out: outPath,
        recordCount: report.idb?.recordCount ?? 0,
        assetCount: report.idb?.assetCount ?? 0,
        visionSse: report.mockStats?.visionSse ?? 0,
      };
    }
    return report;
  }

  if (command === 'reset-state') {
    if (worker) {
      await worker.evaluate(async () => {
        await chrome.storage.local.remove('vrc_settings');
        await new Promise((resolve) => {
          const req = indexedDB.deleteDatabase('vrc-history');
          req.onsuccess = () => resolve();
          req.onerror = () => resolve();
          req.onblocked = () => resolve();
        });
      });
    }
    resetStats();
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(
      () => {
        const img = document.getElementById('target');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      },
      { timeout: 15_000 },
    );
    return { ok: true, reset: true };
  }

  throw new Error(`Unknown daemon command "${command}"`);
}

function createServer({ runId, getCtx, onShutdown }) {
  const stats = {
    models: 0,
    visionSse: 0,
    visionTwoStage: 0,
    visionSlow: 0,
    imageEdits: 0,
    imageGenerations: 0,
    openRouterChat: 0,
    openRouterHadRefImage: false,
    genOnly: 0,
    requests: [],
  };

  const resetStats = () => {
    stats.models = 0;
    stats.visionSse = 0;
    stats.visionTwoStage = 0;
    stats.visionSlow = 0;
    stats.imageEdits = 0;
    stats.imageGenerations = 0;
    stats.openRouterChat = 0;
    stats.openRouterHadRefImage = false;
    stats.genOnly = 0;
    stats.requests = [];
  };

  const recordRequest = (method, url) => {
    if (url.startsWith('/__control/')) return;
    stats.requests.push({ method, url, at: Date.now() });
    if (stats.requests.length > 200) stats.requests.shift();
  };

  let cmdQueue = Promise.resolve();

  const server = http.createServer(async (req, res) => {
    const reqUrl = req.url ?? '/';
    const pathname = reqUrl.split('?')[0];
    recordRequest(req.method ?? 'GET', pathname);

    if (pathname === '/__control/health' && req.method === 'GET') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, runId, daemonPid: process.pid }));
      return;
    }

    if (pathname === '/__control/cmd' && req.method === 'POST') {
      const raw = await readRequestBody(req);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
        return;
      }
      const ctx = getCtx();
      if (!ctx) {
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: 'Daemon still initializing' }));
        return;
      }
      const runTask = () =>
        executeDaemonCommand({ ...ctx, stats, resetStats }, body.command, body.flags ?? {});
      const pending = cmdQueue.then(runTask, runTask);
      cmdQueue = pending.then(
        () => undefined,
        () => undefined,
      );
      try {
        const result = await pending;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      return;
    }

    if (pathname === '/__control/shutdown' && req.method === 'POST') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      setImmediate(() => {
        void onShutdown();
      });
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>CAIBI Verify Target (${runId})</title></head>` +
          `<body style="margin:0;padding:24px;background:#f0f0f0;font-family:monospace">` +
          `<h1>CAIBI Verify Target</h1>` +
          `<img id="target" src="/img.jpg" width="720" style="display:block;border:1px solid #222" />` +
          `</body></html>`,
      );
      return;
    }

    if (pathname === '/img.jpg') {
      res.setHeader('Content-Type', 'image/jpeg');
      fs.createReadStream(FIXTURE_IMAGE).pipe(res);
      return;
    }

    if (
      (pathname === '/v1/models' ||
        pathname === '/two-stage/v1/models' ||
        pathname === '/slow/v1/models') &&
      req.method === 'GET'
    ) {
      stats.models += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }, { id: 'qwen-vl-max' }] }));
      return;
    }

    if (pathname === '/v1/chat/completions' && req.method === 'POST') {
      await readRequestBody(req);
      stats.visionSse += 1;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      const jsonStr = JSON.stringify(MOCK_COMPILED_RESULT);
      const mid = Math.floor(jsonStr.length / 2);
      const chunks = [
        { choices: [{ delta: { reasoning_content: 'Analyzing composition and palette...' } }] },
        { choices: [{ delta: { content: jsonStr.slice(0, mid) } }] },
        { choices: [{ delta: { content: jsonStr.slice(mid) } }] },
      ];
      let idx = 0;
      const sendNext = () => {
        if (res.writableEnded) return;
        if (idx < chunks.length) {
          res.write(`data: ${JSON.stringify(chunks[idx++])}\n\n`);
          setTimeout(sendNext, 35);
        } else {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      };
      sendNext();
      return;
    }

    if (pathname === '/two-stage/v1/chat/completions' && req.method === 'POST') {
      const raw = await readRequestBody(req);
      stats.visionTwoStage += 1;
      let hasImage = false;
      try {
        const body = JSON.parse(raw);
        const content = body?.messages?.[1]?.content;
        hasImage = Array.isArray(content) && content.some((p) => p?.type === 'image_url');
      } catch {
        hasImage = false;
      }
      const payload = hasImage
        ? {
            category: MOCK_COMPILED_RESULT.category,
            tags: MOCK_COMPILED_RESULT.tags,
            json_prompt: MOCK_COMPILED_RESULT.json_prompt,
          }
        : { short_prompt: MOCK_COMPILED_RESULT.short_prompt };
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(payload) } }] })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (pathname === '/slow/v1/chat/completions' && req.method === 'POST') {
      await readRequestBody(req);
      stats.visionSlow += 1;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      let ticks = 0;
      const timer = setInterval(() => {
        if (res.writableEnded) {
          clearInterval(timer);
          return;
        }
        ticks += 1;
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `step ${ticks}... ` } }] })}\n\n`,
        );
        if (ticks >= 30) {
          clearInterval(timer);
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(MOCK_COMPILED_RESULT) } }] })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
        }
      }, 400);
      req.on('close', () => clearInterval(timer));
      return;
    }

    if (pathname === '/v1/images/edits' && req.method === 'POST') {
      await readRequestBody(req);
      stats.imageEdits += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ b64_json: TINY_GIF_B64 }] }));
      return;
    }

    if (pathname === '/v1/images/generations' && req.method === 'POST') {
      await readRequestBody(req);
      stats.imageGenerations += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ b64_json: TINY_GIF_B64 }] }));
      return;
    }

    if (pathname === '/openrouter/v1/chat/completions' && req.method === 'POST') {
      const raw = await readRequestBody(req);
      stats.openRouterChat += 1;
      try {
        const body = JSON.parse(raw);
        const content = body?.messages?.[0]?.content;
        stats.openRouterHadRefImage =
          Array.isArray(content) &&
          content.some(
            (p) =>
              p?.type === 'image_url' &&
              typeof p?.image_url?.url === 'string' &&
              p.image_url.url.startsWith('data:'),
          );
      } catch {
        stats.openRouterHadRefImage = false;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                images: [
                  { type: 'image_url', image_url: { url: `data:image/gif;base64,${TINY_GIF_B64}` } },
                ],
              },
            },
          ],
        }),
      );
      return;
    }

    if (pathname === '/gen-only/v1/images/generations' && req.method === 'POST') {
      await readRequestBody(req);
      stats.genOnly += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ b64_json: TINY_GIF_B64 }] }));
      return;
    }

    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: { message: 'Not Found', code: 404 } }));
  });

  return server;
}

async function cmdServe(flags) {
  const paths = getRunPaths(flags['run-id']);
  if (fs.existsSync(paths.stateFile)) {
    const existing = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'));
    if (isPidAlive(existing.daemonPid)) {
      throw new Error(
        `Run "${paths.runId}" is already active (daemonPid=${existing.daemonPid}). Use a distinct --run-id or run teardown first.`,
      );
    }
    fs.rmSync(paths.runDir, { recursive: true, force: true });
  }

  let browser = null;
  let server = null;
  let activeCtx = null;
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await browser?.close();
    } catch {
      const chromePid = browser?.process()?.pid;
      if (chromePid && isPidAlive(chromePid)) {
        try {
          process.kill(chromePid);
        } catch {
          /* ignore */
        }
      }
    }
    try {
      await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    } catch {
      /* ignore */
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  try {
    const build = computeBuildFingerprint();
    if (!fs.existsSync(FIXTURE_IMAGE)) {
      throw new Error(`Missing fixture image: ${FIXTURE_IMAGE}`);
    }
    const executablePath = findChromeExecutable();
    fs.rmSync(paths.profileDir, { recursive: true, force: true });
    fs.mkdirSync(paths.profileDir, { recursive: true });

    server = createServer({
      runId: paths.runId,
      getCtx: () => activeCtx,
      onShutdown: shutdown,
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const serverUrl = `http://127.0.0.1:${port}`;

    browser = await puppeteer.launch({
      executablePath,
      headless: false,
      defaultViewport: { width: 1280, height: 800 },
      ignoreDefaultArgs: ['--disable-extensions'],
      enableExtensions: [DIST_DIR],
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--enable-unsafe-extension-debugging',
        `--user-data-dir=${paths.profileDir}`,
        '--no-first-run',
        '--disable-gpu',
        '--window-size=1280,800',
      ],
    });

    browser.on('disconnected', () => {
      if (!shuttingDown) void shutdown();
    });

    const swTarget = await browser.waitForTarget(
      (t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'),
      { timeout: 20_000 },
    );
    const extensionId = new URL(swTarget.url()).hostname;
    await swTarget.worker();

    const existingPages = await browser.pages();
    const page = existingPages[0] ?? (await browser.newPage());
    const cdp = await page.createCDPSession();
    const contexts = [];
    cdp.on('Runtime.executionContextCreated', (ev) => contexts.push(ev.context));
    await cdp.send('Runtime.enable');
    await page.goto(`${serverUrl}/`, { waitUntil: 'load' });
    await page.waitForFunction(
      () => {
        const img = document.getElementById('target');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      },
      { timeout: 15_000 },
    );
    const extOrigin = `chrome-extension://${extensionId}`;
    const ctxDeadline = Date.now() + 10_000;
    while (Date.now() < ctxDeadline) {
      if (contexts.some((c) => c.origin === extOrigin)) break;
      await sleep(50);
    }
    await cdp.detach().catch(() => {});

    const state = {
      runId: paths.runId,
      daemonPid: process.pid,
      chromePid: browser.process()?.pid ?? null,
      serverUrl,
      port,
      extensionId,
      build,
      profileDir: paths.profileDir,
      evidenceDir: paths.evidenceDir,
      startedAt: new Date().toISOString(),
    };
    activeCtx = { state, browser, page };
    writeJsonAtomic(paths.stateFile, state);
    console.log(`READY ${JSON.stringify(state)}`);
  } catch (err) {
    writeJsonAtomic(paths.errorFile, {
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    console.error(err instanceof Error ? err.message : String(err));
    await shutdown();
    process.exit(1);
  }
}

async function cmdLaunchDetached(flags) {
  const paths = getRunPaths(flags['run-id']);
  computeBuildFingerprint();
  findChromeExecutable();

  if (fs.existsSync(paths.stateFile)) {
    const existing = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'));
    if (isPidAlive(existing.daemonPid)) {
      throw new Error(
        `Run "${paths.runId}" is already active (daemonPid=${existing.daemonPid}). Use a distinct --run-id or run teardown first.`,
      );
    }
    fs.rmSync(paths.runDir, { recursive: true, force: true });
  }

  fs.mkdirSync(paths.runDir, { recursive: true });
  fs.rmSync(paths.errorFile, { recursive: true, force: true });
  const logFd = fs.openSync(paths.logFile, 'w');
  const child = spawn(process.execPath, [SCRIPT_PATH, 'serve', '--run-id', paths.runId], {
    cwd: REPO_ROOT,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  child.unref();
  fs.closeSync(logFd);

  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(paths.errorFile)) {
      const errData = JSON.parse(fs.readFileSync(paths.errorFile, 'utf8'));
      throw new Error(`Launch failed: ${errData.message}`);
    }
    if (fs.existsSync(paths.stateFile)) {
      const state = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'));
      const res = await fetch(`${state.serverUrl}/__control/health`).catch(() => null);
      if (res?.ok) {
        console.log(JSON.stringify({ ok: true, ...state }, null, 2));
        return;
      }
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for launch of run "${paths.runId}" (see ${paths.logFile})`);
}

async function callDaemon(runId, command, flags) {
  const { state } = readState(runId);
  const res = await fetch(`${state.serverUrl}/__control/cmd`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command, flags }),
  });
  const payload = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || !payload.ok) {
    throw new Error(payload.error ?? `Command "${command}" failed with HTTP ${res.status}`);
  }
  return { state, result: payload.result };
}

async function cmdDoctor(flags) {
  const { state } = readState(flags['run-id']);
  const checks = {
    daemonAlive: isPidAlive(state.daemonPid),
    serverOwned: false,
    buildCurrent: false,
    browserConnected: false,
    serviceWorkerActive: false,
    targetImageLoaded: false,
  };
  let shadowHudMounted = false;

  let currentBuild = null;
  try {
    currentBuild = computeBuildFingerprint();
    checks.buildCurrent = currentBuild.hash === state.build.hash;
  } catch {
    checks.buildCurrent = false;
  }

  let runtime = null;
  const healthRes = await fetch(`${state.serverUrl}/__control/health`).catch(() => null);
  if (healthRes?.ok) {
    const h = await healthRes.json();
    checks.serverOwned = h.runId === state.runId && h.daemonPid === state.daemonPid;
  }

  if (checks.serverOwned) {
    const { result } = await callDaemon(state.runId, 'doctor', {});
    checks.browserConnected = Boolean(result.browserConnected);
    checks.serviceWorkerActive = Boolean(result.serviceWorkerActive);
    checks.targetImageLoaded = Boolean(result.targetImageLoaded);
    shadowHudMounted = Boolean(result.shadowHudMounted);
    runtime = result.runtime ?? null;
  }

  const healthy = Object.values(checks).every(Boolean);
  console.log(
    JSON.stringify(
      {
        healthy,
        runId: state.runId,
        extensionId: state.extensionId,
        buildVersion: state.build.version,
        buildHash: state.build.hash,
        currentBuildHash: currentBuild?.hash ?? null,
        serverUrl: state.serverUrl,
        evidenceDir: state.evidenceDir,
        shadowHudMounted,
        checks,
        runtime,
      },
      null,
      2,
    ),
  );
  if (!healthy) process.exit(1);
}

async function cmdTeardown(flags) {
  const paths = getRunPaths(flags['run-id']);
  let state = null;
  if (fs.existsSync(paths.stateFile)) {
    state = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'));
  }

  if (state?.serverUrl) {
    await fetch(`${state.serverUrl}/__control/shutdown`, { method: 'POST' }).catch(() => null);
  }

  const waitDead = async (pid, maxMs) => {
    const end = Date.now() + maxMs;
    while (Date.now() < end) {
      if (!isPidAlive(pid)) return true;
      await sleep(150);
    }
    return !isPidAlive(pid);
  };

  if (state?.daemonPid && isPidAlive(state.daemonPid)) {
    const exited = await waitDead(state.daemonPid, 5000);
    if (!exited) {
      try {
        process.kill(state.daemonPid);
      } catch {
        /* ignore */
      }
      await waitDead(state.daemonPid, 2000);
    }
  }

  if (state?.chromePid && isPidAlive(state.chromePid)) {
    const exited = await waitDead(state.chromePid, 3000);
    if (!exited) {
      try {
        process.kill(state.chromePid);
      } catch {
        /* ignore */
      }
      await waitDead(state.chromePid, 2000);
    }
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(paths.runDir, { recursive: true, force: true });
      break;
    } catch {
      await sleep(300);
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        runId: paths.runId,
        removedRunDir: paths.runDir,
        evidenceDirPreserved: paths.evidenceDir,
      },
      null,
      2,
    ),
  );
}

function printHelp() {
  console.log(`control-caibi.mjs — Isolated Chrome MV3 verification harness for 传彩笔 CAIBI

Commands:
  serve          --run-id <id>   Start foreground daemon (recommended for background task runners)
  launch         --run-id <id>   Start detached daemon (for interactive shells / single-script runs)
  doctor         --run-id <id>
  trigger        --run-id <id> --mode <alt-rightclick|alt-q|badge|open-workbench>
  click          --run-id <id> (--text <substr> | --card-title <substr>) [--index <n>] [--last] [--exact]
  fill           --run-id <id> (--placeholder <substr> | --textarea | --input) --value <str> [--index <n>]
  select         --run-id <id> --value <option> [--index <n>]
  upload         --run-id <id> --file <path> [--index <n>]
  press          --run-id <id> --key <Key>
  wait           --run-id <id> --text <substr> [--absent] [--timeout <ms>]
  reload         --run-id <id>
  snapshot       --run-id <id> [--out <path.json>]
  screenshot     --run-id <id> --out <path.png>
  inspect-state  --run-id <id> [--out <path.json>]
  reset-state    --run-id <id>
  teardown       --run-id <id>`);
}

const REMOTE_COMMANDS = new Set([
  'trigger',
  'click',
  'fill',
  'select',
  'upload',
  'press',
  'wait',
  'reload',
  'snapshot',
  'screenshot',
  'inspect-state',
  'reset-state',
]);

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === 'serve') return await cmdServe(flags);
  if (command === 'launch') return await cmdLaunchDetached(flags);
  if (command === 'doctor') return await cmdDoctor(flags);
  if (command === 'teardown') return await cmdTeardown(flags);
  if (REMOTE_COMMANDS.has(command)) {
    const { result } = await callDaemon(flags['run-id'], command, flags);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  printHelp();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
