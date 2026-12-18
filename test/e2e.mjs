import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const proj = path.resolve(here, '..');
const dist = path.join(proj, '.output', 'chrome-mv3');
const imgPath = path.join(here, 'fixtures', 'test-image.jpg');
const profileDir = path.join(proj, 'test', '.tmp-profile');
const PORT = 18742;

fs.rmSync(profileDir, { recursive: true, force: true });

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  String(process.env.LOCALAPPDATA ?? '') + '\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const executablePath = CHROME_CANDIDATES.find((p) => p && fs.existsSync(p));
if (!executablePath) throw new Error('未找到可用的 Chrome 可执行文件');
console.log('browser:', executablePath);

let sseCalls = 0;
let imageEditCalls = 0;
let imageGenCalls = 0;
let openRouterChatCalls = 0;
let openRouterHadRefImage = false;
let chatNoModCalls = 0;
let genOnlyCalls = 0;
let chatSseCalls = 0;
let chat400Calls = 0;
let noV1FallbackCalls = 0;
let chatSseErrCalls = 0;
let crossImgFetchCount = 0;

const MOCK_COMPILED_JSON = {
  category: '瑞士平面海报 · E2E SSE',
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

const dynamicFixtures = new Map();

const server = http.createServer((req, res) => {
  if (req.url?.startsWith('/dyn/')) {
    if (req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        dynamicFixtures.set(req.url, {
          type: req.headers['content-type'] || 'application/octet-stream',
          buf: Buffer.concat(chunks),
        });
        res.statusCode = 200;
        res.end('ok');
      });
      return;
    }
    const entry = dynamicFixtures.get(req.url);
    if (!entry) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.setHeader('Content-Type', entry.type);
    res.end(entry.buf);
    return;
  }
  if (req.url === '/' || req.url === '/index.html') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(
      `<!doctype html><html><body style="margin:0;background:#f0f0f0;font-family:monospace">` +
        `<h1>VRC E2E Target Page</h1>` +
        `<img id="target" src="/img.jpg" width="720" style="display:block" />` +
        `</body></html>`,
    );
    return;
  }
  if (req.url === '/img.jpg') {
    res.setHeader('Content-Type', 'image/jpeg');
    fs.createReadStream(imgPath).pipe(res);
    return;
  }
  if (req.url === '/v1/models') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }, { id: 'qwen-vl-max' }] }));
    return;
  }
  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    req.resume();
    req.on('end', () => {
      sseCalls += 1;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      const jsonStr = JSON.stringify(MOCK_COMPILED_JSON);
      const mid = Math.floor(jsonStr.length / 2);
      const chunks = [
        { choices: [{ delta: { reasoning_content: 'Analyzing grid and palette...' } }] },
        { choices: [{ delta: { content: jsonStr.slice(0, mid) } }] },
        { choices: [{ delta: { content: jsonStr.slice(mid) } }] },
      ];
      let i = 0;
      const sendNext = () => {
        if (i < chunks.length) {
          res.write(`data: ${JSON.stringify(chunks[i++])}\n\n`);
          setTimeout(sendNext, 40);
        } else {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      };
      sendNext();
    });
    return;
  }
  if (req.url === '/v1/images/edits' && req.method === 'POST') {
    req.resume();
    req.on('end', () => {
      imageEditCalls += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ b64_json: 'R0lGODlhAQABAAAAACw=' }] }));
    });
    return;
  }
  if (req.url === '/v1/images/generations' && req.method === 'POST') {
    req.resume();
    req.on('end', () => {
      imageGenCalls += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ b64_json: 'R0lGODlhAQABAAAAACw=' }] }));
    });
    return;
  }
  if (
    (req.url === '/openrouter/v1/images/edits' ||
      req.url === '/openrouter/v1/images/generations' ||
      req.url === '/chat-nomod/v1/images/edits' ||
      req.url === '/chat-sse/v1/images/edits' ||
      req.url === '/chat-sse/v1/images/generations' ||
      req.url === '/chat-400/v1/images/edits' ||
      req.url === '/chat-400/v1/images/generations' ||
      req.url === '/gen-only/v1/images/edits' ||
      req.url === '/gen-only/v1/chat/completions') &&
    req.method === 'POST'
  ) {
    req.resume();
    req.on('end', () => {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'Not Found', code: 404 } }));
    });
    return;
  }
  if (req.url === '/openrouter/v1/chat/completions' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      openRouterChatCalls += 1;
      try {
        const body = JSON.parse(raw);
        const content = body?.messages?.[0]?.content;
        openRouterHadRefImage =
          Array.isArray(content) &&
          content.some((p) => p?.type === 'image_url' && typeof p?.image_url?.url === 'string' && p.image_url.url.startsWith('data:'));
      } catch { /* ignore */ }
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                images: [{ type: 'image_url', image_url: { url: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' } }],
              },
            },
          ],
        }),
      );
    });
    return;
  }
  if (req.url === '/chat-nomod/v1/chat/completions' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      chatNoModCalls += 1;
      const body = JSON.parse(raw);
      if (body.modalities) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'unsupported modalities' } }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '![char](data:image/gif;base64,R0lGODlhAQABAAAAACw=)' } }],
        }),
      );
    });
    return;
  }
  if (req.url === '/gen-only/v1/images/generations' && req.method === 'POST') {
    req.resume();
    req.on('end', () => {
      genOnlyCalls += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ b64_json: 'R0lGODlhAQABAAAAACw=' }] }));
    });
    return;
  }
  if (req.url === '/chat-sse/v1/chat/completions' && req.method === 'POST') {
    req.resume();
    req.on('end', () => {
      chatSseCalls += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"choices":[{"delta":{"content":"![out]("}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"data:image/gif;base64,R0lGODlhAQABAAAAACw=)"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    return;
  }
  if (req.url === '/chat-400/v1/chat/completions' && req.method === 'POST') {
    req.resume();
    req.on('end', () => {
      chat400Calls += 1;
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'bad model id' } }));
    });
    return;
  }
  if (req.url === '/no-v1/v1/images/edits' && req.method === 'POST') {
    req.resume();
    req.on('end', () => {
      noV1FallbackCalls += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ b64_json: 'R0lGODlhAQABAAAAACw=' }] }));
    });
    return;
  }
  if (
    (req.url === '/chat-sse-err/v1/images/edits' || req.url === '/chat-sse-err/v1/images/generations') &&
    req.method === 'POST'
  ) {
    req.resume();
    req.on('end', () => {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'Not Found', code: 404 } }));
    });
    return;
  }
  if (req.url === '/chat-sse-err/v1/chat/completions' && req.method === 'POST') {
    req.resume();
    req.on('end', () => {
      chatSseErrCalls += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"error":{"message":"sse quota exceeded"}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    return;
  }
  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error: { message: 'Not Found', code: 404 } }));
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
console.log(`local page: http://127.0.0.1:${PORT}/`);

const crossServer = http.createServer((req, res) => {
  const urlPath = (req.url ?? '/').split('?')[0];
  if (urlPath === '/cross.jpg') {
    crossImgFetchCount += 1;
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(imgPath).pipe(res);
    return;
  }
  if (urlPath === '/cross-lru.jpg') {
    res.setHeader('Content-Type', 'image/jpeg');
    fs.createReadStream(imgPath).pipe(res);
    return;
  }
  if (urlPath === '/cross.svg') {
    res.setHeader('Content-Type', 'image/svg+xml');
    res.end(
      '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160">' +
        '<rect width="240" height="160" fill="#102030"/>' +
        '<circle cx="120" cy="80" r="50" fill="#D9381E"/>' +
        '</svg>',
    );
    return;
  }
  res.statusCode = 404;
  res.end('not found');
});
await new Promise((r) => crossServer.listen(0, '127.0.0.1', r));
const CROSS_PORT = crossServer.address().port;

const browser = await puppeteer.launch({
  executablePath,
  headless: false, // 真实窗口模式，保证扩展完整生命周期
  defaultViewport: { width: 1280, height: 800 },
  ignoreDefaultArgs: ['--disable-extensions'],
  enableExtensions: [dist], // CDP Extensions.loadUnpacked —— Chrome 137+ 移除 --load-extension 后的官方通道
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

const results = [];
const check = (name, ok) => {
  results.push([name, ok]);
  console.log(`${ok ? '✅' : '❌'} ${name}`);
};

/** Read the full textContent of the first shadow host appended by the content script. */
const shadowText = (page) =>
  page.evaluate(() => {
    const host = [...document.body.children].find((el) => el.shadowRoot);
    return host ? host.shadowRoot.textContent : '';
  });

const shadowClick = (page, query, index = 0) =>
  page.evaluate(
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

const shadowSetInput = (page, placeholderSub, value) =>
  page.evaluate(
    (sub, val) => {
      const host = [...document.body.children].find((el) => el.shadowRoot);
      const input = [...(host?.shadowRoot?.querySelectorAll('input') ?? [])].find((el) =>
        (el.placeholder ?? '').includes(sub),
      );
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, val);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    },
    placeholderSub,
    value,
  );

try {
  let swTarget = await browser.waitForTarget(
    (t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'),
    { timeout: 20000 },
  ).catch(() => null);
  if (!swTarget) {
    console.log('  当前 targets:', browser.targets().map((t) => `${t.type()}:${t.url()}`).join(' | '));
    throw new Error('未发现扩展 Service Worker target');
  }
  check('background service worker 已启动', Boolean(swTarget));

  const worker = await swTarget.worker();

  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load' });

  await page.waitForFunction(
    () => {
      const img = document.getElementById('target');
      return Boolean(img && img.complete && img.naturalWidth > 0);
    },
    { timeout: 15000 },
  );
  await new Promise((r) => setTimeout(r, 200));
  const shadowBeforeTrigger = await page.evaluate(
    () => Boolean(document.querySelector('vrc-hud')) || [...document.body.children].some((el) => el.shadowRoot),
  );
  check('初始加载未触发时不挂载 Shadow DOM HUD（懒加载存根）', !shadowBeforeTrigger);

  // --- Module A: hover then Alt+RightClick trigger ---
  const img = await page.$('#target');
  const box = await img.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
  await new Promise((r) => setTimeout(r, 400));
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
  console.log('  Alt+RightClick 已派发');

  // --- Module B: 0-token physics rendered & stops at manual confirmation ---
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          el.shadowRoot.textContent.includes('HARD FACTS') &&
          el.shadowRoot.textContent.includes('开始 Vision LLM 解构'),
      ),
    { timeout: 20000 },
  );
  await new Promise((r) => setTimeout(r, 250));
  const confirmText = await shadowText(page);
  check('Physics Bar（Hard Facts）已渲染且停留在待确认态（未自动调 LLM）', !confirmText.includes('LLM 编译失败'));

  check('色板 Hex 输出（5 色 #XXXXXX）', (confirmText.match(/#[0-9A-Fa-f]{6}/g) ?? []).length >= 5);
  check('宽高比 + 推荐 --ar 标签', /--ar/.test(confirmText));
  check('明度三分区（SHADOWS / MIDTONES / HIGHLIGHTS）', /SHADOWS/.test(confirmText) && /MIDTONES/.test(confirmText) && /HIGHLIGHTS/.test(confirmText));
  check('光调标签（Balanced Flat / Low-Key 等）', /Balanced Flat|Low-Key|High-Key|Chiaroscuro/.test(confirmText));
  check('尺寸读取（800×600）', /800\s*×\s*600/.test(confirmText));

  // --- Click confirm button to trigger LLM -> friendly error without API Key ---
  await shadowClick(page, '开始 Vision LLM 解构');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) => el.shadowRoot && el.shadowRoot.textContent.includes('API Key'),
      ),
    { timeout: 20000 },
  );
  check('手动确认后调用后台 → 无 Key 友好报错', true);

  await page.screenshot({ path: path.join(here, 'acceptance-hud.png') });
  console.log('screenshot → test/acceptance-hud.png');

  // --- Alt+Q trigger ---
  await shadowClick(page, '关闭');
  await page.waitForFunction(
    () => ![...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('HARD FACTS')),
    { timeout: 5000 },
  );
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 3 });
  await page.keyboard.down('Alt');
  await page.keyboard.press('KeyQ');
  await page.keyboard.up('Alt');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('HARD FACTS')),
    { timeout: 10000 },
  );
  check('Alt+Q 快捷键触发 HUD 成功', true);

  // --- Settings Modal: configure main Vision API (with model fetch) + optional Image Gen + triggerMode ---
  await shadowClick(page, '设置');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('BYOK SETTINGS')),
    { timeout: 5000 },
  );
  await shadowSetInput(page, 'api.openai.com', `http://127.0.0.1:${PORT}/v1`);
  await shadowSetInput(page, 'sk-…', 'sk-e2e-test');
  await shadowClick(page, '拉取模型', 0);
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('已拉取 2 个模型')),
    { timeout: 5000 },
  );
  await page.evaluate(() => {
    const host = [...document.body.children].find((el) => el.shadowRoot);
    const sel = host.shadowRoot.querySelector('select');
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    setter?.call(sel, 'qwen-vl-max');
    sel?.dispatchEvent(new Event('change', { bubbles: true }));
  });

  // Expand optional Image Gen config and set OpenAI-Compatible image model
  await shadowClick(page, 'IMAGE GEN');
  await shadowSetInput(page, 'dall-e-3', 'gpt-image-mock');

  await shadowClick(page, '两者同时启用');
  await shadowClick(page, 'SAVE SETTINGS');
  await new Promise((r) => setTimeout(r, 300));
  const savedCfg = await worker.evaluate(() => chrome.storage.local.get('vrc_settings'));
  check(
    'Settings 拉取模型、可选生图模型与触发模式保存成功',
    savedCfg?.vrc_settings?.triggerMode === 'both' &&
      savedCfg?.vrc_settings?.model === 'qwen-vl-max' &&
      savedCfg?.vrc_settings?.imageGenModel === 'gpt-image-mock',
  );

  // --- Floating [+] badge trigger -> Parallel Optional: Extract Character Asset + SSE Stream Compile ---
  await shadowClick(page, '关闭');
  await page.mouse.move(5, 5);
  await new Promise((r) => setTimeout(r, 250));
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.textContent === '[+]'),
    { timeout: 5000 },
  );
  await page.evaluate(() => {
    const b = [...document.body.children].find((el) => el.textContent === '[+]');
    b?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  });
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('提取人物资产图')),
    { timeout: 10000 },
  );
  check('悬浮 [+] 徽章触发进入待确认态成功', true);

  // Step A (Parallel Optional): extract 50/50 character asset image directly from confirm card
  await shadowClick(page, '提取人物资产图');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('人物资产图已存入全局资产库')),
    { timeout: 10000 },
  );
  check('并行可选：直接提取人物资产图并存入全局资产库', imageEditCalls === 1);

  // Step A2 (Parallel Optional): anime-to-real direct character asset extraction from confirm card
  await shadowClick(page, '漫转真人资产图');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('漫转真人 ')),
    { timeout: 10000 },
  );
  check('并行可选：直接生成漫转真人资产图并存入全局资产库', imageEditCalls === 2);

  // Step B (Parallel Optional): click to run SSE streaming Vision LLM compilation
  await shadowClick(page, '开始 Vision LLM 解构');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          el.shadowRoot.textContent.includes('JSON PROMPT') &&
          el.shadowRoot.textContent.includes('SHORT PROMPT'),
      ),
    { timeout: 15000 },
  );
  const readyText = await shadowText(page);
  check(
    'SSE 流式解构（含思考分片 + 空闲重置）并渲染双区块（JSON + 精简版）成功',
    sseCalls === 1 &&
      readyText.includes('瑞士平面海报 · E2E SSE') &&
      readyText.includes('按 JSON 提示词生图') &&
      readyText.includes('按精简版提示词生图') &&
      readyText.includes('瑞士国际主义平面海报，几何方块非对称视觉中心') &&
      !readyText.includes('自定义主体'),
  );
  check(
    'JSON 与精简提示词均固定写入图像比例（aspect_ratio + 画幅比例）',
    readyText.includes('aspect_ratio') && readyText.includes('4:3') && readyText.includes('画幅比例 4:3'),
  );

  await page.screenshot({ path: path.join(here, 'acceptance-hud.png') });
  console.log('screenshot → test/acceptance-hud.png');

  // --- Ticket 09: content-hash compile cache ---
  await shadowClick(page, '强制重新编译');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          el.shadowRoot.textContent.includes('JSON PROMPT') &&
          el.shadowRoot.textContent.includes('SHORT PROMPT'),
      ),
    { timeout: 15000 },
  );
  check('强制重新编译绕过本地缓存，发起全新流式编译', sseCalls === 2);

  // Re-trigger the SAME image: confirm → compile → must hit the local cache (no new SSE request)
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
        (el) => el.shadowRoot && el.shadowRoot.textContent.includes('开始 Vision LLM 解构'),
      ),
    { timeout: 10000 },
  );
  await shadowClick(page, '开始 Vision LLM 解构');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          el.shadowRoot.textContent.includes('JSON PROMPT') &&
          el.shadowRoot.textContent.includes('SHORT PROMPT'),
      ),
    { timeout: 15000 },
  );
  const cachedText = await shadowText(page);
  check(
    '同图重复编译命中本地内容哈希缓存（未发起外部 LLM 请求）',
    sseCalls === 2 && cachedText.includes('命中本地编译缓存'),
  );

  // Generate image from Short Prompt using saved character asset as reference (垫图)
  await shadowClick(page, '按精简版提示词生图');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('从人物资产库挑选垫图')),
    { timeout: 5000 },
  );
  await page.evaluate(() => {
    const host = [...document.body.children].find((el) => el.shadowRoot);
    const card = [...host.shadowRoot.querySelectorAll('div')].find((d) =>
      (d.title ?? '').includes('点击设为垫图'),
    );
    card?.click();
  });
  await shadowClick(page, '生成图片', 1);
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          el.shadowRoot.textContent.includes('下载 PNG') &&
          el.shadowRoot.textContent.includes('已存入历史'),
      ),
    { timeout: 10000 },
  );
  check('选用历史人物资产图作为垫图生成图片成功并写入历史', imageEditCalls === 3);

  // Also generate image from JSON Prompt and verify both persist in history
  await shadowClick(page, '生成图片', 0);
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) => el.shadowRoot && el.shadowRoot.textContent.includes('已生成图片（2，已存入历史）'),
      ),
    { timeout: 10000 },
  );
  check('按 JSON 提示词生图并写入历史', imageEditCalls === 4);

  // Reload page to prove IndexedDB persistence across page reloads
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(
    () => {
      const img = document.getElementById('target');
      return Boolean(img && img.complete && img.naturalWidth > 0);
    },
    { timeout: 15000 },
  );
  await new Promise((r) => setTimeout(r, 200));
  const shadowAfterReloadBeforeTrigger = await page.evaluate(
    () => Boolean(document.querySelector('vrc-hud')) || [...document.body.children].some((el) => el.shadowRoot),
  );
  check('刷新页面未触发前不挂载 Shadow DOM HUD', !shadowAfterReloadBeforeTrigger);
  const imgAfterReload = await page.$('#target');
  const boxAfterReload = await imgAfterReload.boundingBox();
  await page.mouse.move(
    boxAfterReload.x + boxAfterReload.width / 2,
    boxAfterReload.y + boxAfterReload.height / 2,
    { steps: 3 },
  );
  await page.keyboard.down('Alt');
  await page.keyboard.press('KeyQ');
  await page.keyboard.up('Alt');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('HARD FACTS')),
    { timeout: 10000 },
  );

  // Verify HistoryDrawer reads the SSE-compiled record from extension-origin IndexedDB
  await shadowClick(page, '历史');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('瑞士平面海报 · E2E SSE')),
    { timeout: 5000 },
  );
  check('History 抽屉读取全局 IndexedDB 记录成功', true);

  await shadowClick(page, '生成图片 (');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          el.shadowRoot.textContent.includes('生成图片 (2)') &&
          el.shadowRoot.textContent.includes('瑞士平面海报 · E2E SSE · JSON') &&
          el.shadowRoot.textContent.includes('瑞士平面海报 · E2E SSE · 精简版') &&
          el.shadowRoot.textContent.includes('下载图片'),
      ),
    { timeout: 5000 },
  );
  check('页面刷新后 History 抽屉「生成图片」标签页仍展示 JSON 与精简版生成图片', true);

  // Click a generated image item to open its parent record in HudWorkspace
  await page.evaluate(() => {
    const host = [...document.body.children].find((el) => el.shadowRoot);
    const row = [...(host?.shadowRoot?.querySelectorAll('div') ?? [])].find(
      (d) => d.title === '点击打开所属解剖记录',
    );
    row?.click();
  });
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) => el.shadowRoot && el.shadowRoot.textContent.includes('已生成图片（2，已存入历史）'),
      ),
    { timeout: 5000 },
  );
  check('点击「生成图片」列表项跳转回所属解剖记录并展示已生成图片', true);

  // Delete one generated image from HistoryDrawer while parent record is open and verify live sync
  await shadowClick(page, '历史');
  await shadowClick(page, '生成图片 (');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('生成图片 (2)')),
    { timeout: 5000 },
  );
  await page.evaluate(() => {
    const host = [...document.body.children].find((el) => el.shadowRoot);
    const delBtn = [...(host?.shadowRoot?.querySelectorAll('button') ?? [])].find(
      (b) => b.title === '删除生成图片',
    );
    delBtn?.click();
  });
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          el.shadowRoot.textContent.includes('确认?') &&
          el.shadowRoot.textContent.includes('生成图片 (2)'),
      ),
    { timeout: 5000 },
  );
  check('单条删除首次点击进入「确认?」防呆态且未立即删除', true);
  await shadowClick(page, '确认?');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          el.shadowRoot.textContent.includes('生成图片 (1)') &&
          el.shadowRoot.textContent.includes('已生成图片（1，已存入历史）'),
      ),
    { timeout: 5000 },
  );
  check('在 History 抽屉二次确认删除生成图片后工作区 ③ GENERATED 同步更新', true);

  await shadowClick(page, '人物资产 (');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('50/50 角色')),
    { timeout: 5000 },
  );
  const assetsTabText = await shadowText(page);
  check(
    '人物资产列表不暴露后台提示词“复制提示词”按钮，且展示上传入口',
    assetsTabText.includes('下载 PNG') &&
      !assetsTabText.includes('复制提示词') &&
      assetsTabText.includes('+ 上传人物资产'),
  );

  // Star the second asset (☆) and verify it pins to top (★)
  const starResult = await page.evaluate(async () => {
    const host = [...document.body.children].find((el) => el.shadowRoot);
    const starBtns = [...(host?.shadowRoot?.querySelectorAll('button') ?? [])].filter(
      (b) => b.title === '加星并置顶',
    );
    const second = starBtns[1];
    if (!second) return { clicked: false };
    second.click();
    return { clicked: true };
  });
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) => el.shadowRoot && el.shadowRoot.textContent.includes('★'),
      ),
    { timeout: 5000 },
  );
  check('人物资产加星（★）并置顶成功', starResult.clicked);

  // --- OpenRouter / chat-completions fallback when /images/edits & /images/generations return 404 ---
  await worker.evaluate(async (url) => {
    const obj = await chrome.storage.local.get('vrc_settings');
    await chrome.storage.local.set({
      vrc_settings: { ...obj.vrc_settings, imageGenBaseUrl: url },
    });
  }, `http://127.0.0.1:${PORT}/openrouter/v1/chat/completions`);
  await shadowClick(page, '提取人物资产图');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('✓ 已提取人物资产图并存入资产库')),
    { timeout: 10000 },
  );
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          [...el.shadowRoot.querySelectorAll('button')].some(
            (b) => (b.textContent ?? '').trim() === '提取人物资产图' && !b.disabled,
          ),
      ),
    { timeout: 5000 },
  );
  check(
    'OpenRouter 404 回退 /chat/completions（保留垫图 + 规范化 Base URL）提取人物资产图成功',
    openRouterChatCalls === 1 && openRouterHadRefImage,
  );

  // --- /chat/completions 400 modalities retry + markdown image response ---
  await worker.evaluate(async (url) => {
    const obj = await chrome.storage.local.get('vrc_settings');
    await chrome.storage.local.set({
      vrc_settings: { ...obj.vrc_settings, imageGenBaseUrl: url },
    });
  }, `http://127.0.0.1:${PORT}/chat-nomod/v1`);
  await shadowClick(page, '提取人物资产图');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          [...el.shadowRoot.querySelectorAll('button')].some(
            (b) => (b.textContent ?? '').trim() === '提取人物资产图' && !b.disabled,
          ),
      ),
    { timeout: 10000 },
  );
  check(
    'Chat 生图 400 modalities 自动降级重试并解析 Markdown 图像成功',
    chatNoModCalls === 2,
  );

  // --- Fallback to /images/generations when both /images/edits and /chat/completions return 404 ---
  await worker.evaluate(async (url) => {
    const obj = await chrome.storage.local.get('vrc_settings');
    await chrome.storage.local.set({
      vrc_settings: { ...obj.vrc_settings, imageGenBaseUrl: url },
    });
  }, `http://127.0.0.1:${PORT}/gen-only/v1`);
  await shadowClick(page, '提取人物资产图');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          [...el.shadowRoot.querySelectorAll('button')].some(
            (b) => (b.textContent ?? '').trim() === '提取人物资产图' && !b.disabled,
          ),
      ),
    { timeout: 10000 },
  );
  check(
    '纯 /images/generations 端点在 /images/edits 与 /chat/completions 均 404 时回退成功',
    genOnlyCalls === 1,
  );

  // --- SSE stream response from /chat/completions image gen ---
  await worker.evaluate(async (url) => {
    const obj = await chrome.storage.local.get('vrc_settings');
    await chrome.storage.local.set({
      vrc_settings: { ...obj.vrc_settings, imageGenBaseUrl: url },
    });
  }, `http://127.0.0.1:${PORT}/chat-sse/v1`);
  await shadowClick(page, '提取人物资产图');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          [...el.shadowRoot.querySelectorAll('button')].some(
            (b) => (b.textContent ?? '').trim() === '提取人物资产图' && !b.disabled,
          ),
      ),
    { timeout: 10000 },
  );
  check('Chat 生图返回 SSE (text/event-stream) 时解析图像成功', chatSseCalls === 1);

  // --- /chat/completions 400 error should not be masked by /images/generations 404 ---
  await worker.evaluate(async (url) => {
    const obj = await chrome.storage.local.get('vrc_settings');
    await chrome.storage.local.set({
      vrc_settings: { ...obj.vrc_settings, imageGenBaseUrl: url },
    });
  }, `http://127.0.0.1:${PORT}/chat-400/v1`);
  await shadowClick(page, '提取人物资产图');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('bad model id')),
    { timeout: 10000 },
  );
  check(
    'Chat 生图 400 错误在 /images/generations 404 时不被掩盖（透传真实 400 错误）',
    chat400Calls === 2,
  );

  // --- Root Base URL without /v1 automatically tries /v1 ---
  await worker.evaluate(async (url) => {
    const obj = await chrome.storage.local.get('vrc_settings');
    await chrome.storage.local.set({
      vrc_settings: { ...obj.vrc_settings, imageGenBaseUrl: url },
    });
  }, `http://127.0.0.1:${PORT}`);
  await shadowClick(page, '提取人物资产图');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          [...el.shadowRoot.querySelectorAll('button')].some(
            (b) => (b.textContent ?? '').trim() === '提取人物资产图' && !b.disabled,
          ),
      ),
    { timeout: 10000 },
  );
  check('根路径 Base URL 未填 /v1 时自动补全 /v1 生图成功', imageEditCalls === 5);

  // --- Sub-path Base URL without /v1 falls back to /v1 on 404 ---
  await worker.evaluate(async (url) => {
    const obj = await chrome.storage.local.get('vrc_settings');
    await chrome.storage.local.set({
      vrc_settings: { ...obj.vrc_settings, imageGenBaseUrl: url },
    });
  }, `http://127.0.0.1:${PORT}/no-v1`);
  await shadowClick(page, '提取人物资产图');
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          [...el.shadowRoot.querySelectorAll('button')].some(
            (b) => (b.textContent ?? '').trim() === '提取人物资产图' && !b.disabled,
          ),
      ),
    { timeout: 10000 },
  );
  check('子路径 Base URL 未填 /v1 且 404 时回退 /v1 生图成功', noV1FallbackCalls === 1);

  // --- All endpoints 404 summarizes all attempted endpoints ---
  await worker.evaluate(async (url) => {
    const obj = await chrome.storage.local.get('vrc_settings');
    await chrome.storage.local.set({
      vrc_settings: { ...obj.vrc_settings, imageGenBaseUrl: url },
    });
  }, `http://127.0.0.1:${PORT}/all-404/v1`);
  await shadowClick(page, '提取人物资产图');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('已尝试端点：')),
    { timeout: 10000 },
  );
  const all404Text = await shadowText(page);
  check(
    '全部端点 404 时清晰汇总已尝试端点',
    all404Text.includes('/all-404/v1/images/edits (404)') &&
      all404Text.includes('/all-404/v1/chat/completions (404)') &&
      all404Text.includes('/all-404/v1/images/generations (404)'),
  );

  // --- SSE stream error payload surfaces real error message ---
  await worker.evaluate(async (url) => {
    const obj = await chrome.storage.local.get('vrc_settings');
    await chrome.storage.local.set({
      vrc_settings: {
        ...obj.vrc_settings,
        imageGenModel: 'gpt-image-mock',
        imageGenBaseUrl: url,
      },
    });
  }, `http://127.0.0.1:${PORT}/chat-sse-err/v1`);
  await shadowClick(page, '提取人物资产图');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('sse quota exceeded')),
    { timeout: 10000 },
  );
  check('Chat 生图 SSE 返回 error 载荷时透传真实错误信息', chatSseErrCalls === 1);

  await page.mouse.move(5, 5);
  await new Promise((r) => setTimeout(r, 250));
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.textContent === '[+]'),
    { timeout: 5000 },
  );
  await worker.evaluate(async () => {
    const obj = await chrome.storage.local.get('vrc_settings');
    await chrome.storage.local.set({
      vrc_settings: {
        ...obj.vrc_settings,
        triggerMode: 'shortcut',
        model: '',
      },
    });
  });
  await page.waitForFunction(
    () => ![...document.body.children].some((el) => el.textContent === '[+]'),
    { timeout: 5000 },
  );
  await page.mouse.move(5, 5);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 3 });
  await new Promise((r) => setTimeout(r, 400));
  const badgeAfterShortcutSwitch = await page.evaluate(() =>
    [...document.body.children].some((el) => el.textContent === '[+]'),
  );
  check('切回 shortcut 模式时立即移除悬浮徽章且不再显示', !badgeAfterShortcutSwitch);
  await shadowClick(page, '关闭');
  await page.waitForFunction(
    () => ![...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('HARD FACTS')),
    { timeout: 5000 },
  );
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 3 });
  await page.keyboard.down('Alt');
  await page.keyboard.press('KeyQ');
  await page.keyboard.up('Alt');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('开始 Vision LLM 解构')),
    { timeout: 10000 },
  );
  const sseCallsBeforeEmptyModel = sseCalls;
  await shadowClick(page, '开始 Vision LLM 解构');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('未配置视觉模型')),
    { timeout: 5000 },
  );
  check('视觉模型为空时显式报错提示用户填写（不静默回退）', sseCalls === sseCallsBeforeEmptyModel);

  const cdp = await page.createCDPSession();
  const extContexts = [];
  cdp.on('Runtime.executionContextCreated', (ev) => extContexts.push(ev.context));
  await cdp.send('Runtime.enable');
  await page.waitForFunction(() => true);
  let extCtx = null;
  const ctxDeadline = Date.now() + 5000;
  while (Date.now() < ctxDeadline) {
    extCtx = extContexts.find((c) => c.origin && c.origin.startsWith('chrome-extension://'));
    if (extCtx) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!extCtx) throw new Error('未找到扩展隔离执行上下文');

  const dynMeta = await page.evaluate(async () => {
    async function uploadBlob(pathName, blob) {
      await fetch(pathName, {
        method: 'POST',
        headers: { 'Content-Type': blob.type },
        body: blob,
      });
      return blob.size;
    }

    const makeAlphaCanvas = (size) => {
      const c = document.createElement('canvas');
      c.width = size;
      c.height = size;
      const ctx = c.getContext('2d');
      ctx.clearRect(0, 0, size, size);
      ctx.fillStyle = '#D9381E';
      ctx.fillRect(Math.round(size * 0.25), Math.round(size * 0.25), Math.round(size * 0.5), Math.round(size * 0.5));
      return c;
    };

    const makeOpaqueCanvas = (size) => {
      const c = document.createElement('canvas');
      c.width = size;
      c.height = size;
      const ctx = c.getContext('2d');
      const grad = ctx.createLinearGradient(0, 0, size, size);
      grad.addColorStop(0, '#102030');
      grad.addColorStop(0.5, '#D9381E');
      grad.addColorStop(1, '#F2E8D5');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, size, size);
      for (let i = 0; i < 40; i++) {
        ctx.fillStyle = `rgba(${(i * 37) % 255}, ${(i * 71) % 255}, ${(i * 97) % 255}, 1)`;
        ctx.fillRect((i * 23) % size, (i * 41) % size, Math.round(size * 0.12), Math.round(size * 0.08));
      }
      return c;
    };

    const alphaPngBlob = await new Promise((r) => makeAlphaCanvas(256).toBlob(r, 'image/png'));
    const opaquePngBlob = await new Promise((r) => makeOpaqueCanvas(512).toBlob(r, 'image/png'));
    const alphaWebpSmallBlob = await new Promise((r) => makeAlphaCanvas(256).toBlob(r, 'image/webp', 0.9));
    const alphaWebpLargeBlob = await new Promise((r) => makeAlphaCanvas(1200).toBlob(r, 'image/webp', 0.9));
    const opaqueWebp1024Canvas = makeOpaqueCanvas(1024);
    const opaqueWebp1024Blob = await new Promise((r) => opaqueWebp1024Canvas.toBlob(r, 'image/webp', 0.9));
    const baselinePng1024Blob = await new Promise((r) => opaqueWebp1024Canvas.toBlob(r, 'image/png'));

    await uploadBlob('/dyn/alpha.png', alphaPngBlob);
    await uploadBlob('/dyn/opaque.png', opaquePngBlob);
    await uploadBlob('/dyn/alpha-small.webp', alphaWebpSmallBlob);
    await uploadBlob('/dyn/alpha-large.webp', alphaWebpLargeBlob);
    await uploadBlob('/dyn/opaque-1024.webp', opaqueWebp1024Blob);

    return {
      baselinePng1024Base64Bytes: Math.ceil(baselinePng1024Blob.size / 3) * 4,
      opaqueWebp1024RawBytes: opaqueWebp1024Blob.size,
    };
  });

  const fetchViaExt = async (urlPath) => {
    const r = await cdp.send('Runtime.evaluate', {
      contextId: extCtx.id,
      awaitPromise: true,
      returnByValue: true,
      expression: `chrome.runtime.sendMessage({ type: 'FETCH_IMAGE_BASE64', url: 'http://127.0.0.1:${PORT}${urlPath}' })`,
    });
    return r.result.value;
  };

  const inspectDataUrl = (dataUrl) =>
    page.evaluate(async (du) => {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = du;
      });
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const corner = Array.from(ctx.getImageData(0, 0, 1, 1).data);
      const center = Array.from(ctx.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data);
      return {
        width: img.naturalWidth,
        height: img.naturalHeight,
        cornerAlpha: corner[3],
        centerAlpha: center[3],
        centerRgb: center.slice(0, 3),
      };
    }, dataUrl);

  const alphaPngRes = await fetchViaExt('/dyn/alpha.png');
  const alphaPngInfo = alphaPngRes?.ok ? await inspectDataUrl(alphaPngRes.dataUrl) : null;
  check(
    '透明 PNG 保留 image/png 格式与完整 Alpha 透明通道（无黑底/白底失真）',
    Boolean(
      alphaPngRes?.ok &&
        alphaPngRes.dataUrl.startsWith('data:image/png;base64,') &&
        alphaPngInfo &&
        alphaPngInfo.cornerAlpha === 0 &&
        alphaPngInfo.centerAlpha === 255 &&
        alphaPngInfo.centerRgb[0] > 180,
    ),
  );

  const opaquePngRes = await fetchViaExt('/dyn/opaque.png');
  check(
    '不透明 PNG 自动转码为紧凑 image/jpeg（消除无损 PNG 膨胀）',
    Boolean(opaquePngRes?.ok && opaquePngRes.dataUrl.startsWith('data:image/jpeg;base64,')),
  );

  const alphaWebpSmallRes = await fetchViaExt('/dyn/alpha-small.webp');
  const alphaWebpSmallInfo = alphaWebpSmallRes?.ok ? await inspectDataUrl(alphaWebpSmallRes.dataUrl) : null;
  check(
    '<=1024px 且 <=512KB 透明 WebP 原字节透传保留 image/webp 与 Alpha 通道',
    Boolean(
      alphaWebpSmallRes?.ok &&
        alphaWebpSmallRes.dataUrl.startsWith('data:image/webp;base64,') &&
        alphaWebpSmallInfo &&
        alphaWebpSmallInfo.cornerAlpha === 0 &&
        alphaWebpSmallInfo.centerAlpha === 255,
    ),
  );

  const alphaWebpLargeRes = await fetchViaExt('/dyn/alpha-large.webp');
  const alphaWebpLargeInfo = alphaWebpLargeRes?.ok ? await inspectDataUrl(alphaWebpLargeRes.dataUrl) : null;
  check(
    '>1024px 透明 WebP 缩放并保留 image/png 与 Alpha 透明通道',
    Boolean(
      alphaWebpLargeRes?.ok &&
        alphaWebpLargeRes.dataUrl.startsWith('data:image/png;base64,') &&
        alphaWebpLargeInfo &&
        alphaWebpLargeInfo.width === 1024 &&
        alphaWebpLargeInfo.height === 1024 &&
        alphaWebpLargeInfo.cornerAlpha === 0 &&
        alphaWebpLargeInfo.centerAlpha === 255,
    ),
  );

  const opaqueWebp1024Res = await fetchViaExt('/dyn/opaque-1024.webp');
  const opaqueWebpOutBytes = opaqueWebp1024Res?.dataUrl?.length ?? Infinity;
  check(
    '1024×1024 不透明 WebP 样本输出体积缩减至原 PNG 膨胀体积 1/10 以下',
    Boolean(
      opaqueWebp1024Res?.ok &&
        opaqueWebpOutBytes * 10 < dynMeta.baselinePng1024Base64Bytes,
    ),
  );

  await worker.evaluate(
    async (baseUrl) => {
      const obj = await chrome.storage.local.get('vrc_settings');
      await chrome.storage.local.set({
        vrc_settings: {
          ...obj.vrc_settings,
          model: 'qwen-vl-max',
          imageGenBaseUrl: `${baseUrl}/v1`,
          imageGenModel: 'gpt-image-mock',
        },
      });
    },
    `http://127.0.0.1:${PORT}`,
  );

  await cdp.send('Runtime.evaluate', {
    contextId: extCtx.id,
    expression: `(() => {
      if (globalThis.__vrcE2eIpcHooked) return;
      globalThis.__vrcE2eIpcHooked = true;
      globalThis.__vrcE2eIpc = [];
      const enc = new TextEncoder();
      const origSend = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = function(msg, ...rest) {
        const t0 = performance.now();
        const entry = {
          type: msg?.type ?? 'unknown',
          reqBytes: enc.encode(JSON.stringify(msg ?? null)).length,
          resBytes: 0,
          hasDataUrl: false,
          hasImageToken: false,
          durationMs: 0,
          ok: null,
        };
        globalThis.__vrcE2eIpc.push(entry);
        const p = origSend(msg, ...rest);
        if (p && typeof p.then === 'function') {
          return p.then((res) => {
            entry.durationMs = performance.now() - t0;
            entry.ok = Boolean(res?.ok);
            entry.hasDataUrl = typeof res?.dataUrl === 'string' && res.dataUrl.length > 0;
            entry.hasImageToken = typeof res?.imageToken === 'string' && res.imageToken.length > 0;
            entry.resBytes = enc.encode(JSON.stringify(res ?? null)).length;
            return res;
          });
        }
        return p;
      };
    })()`,
  });

  const resetE2eIpc = () =>
    cdp.send('Runtime.evaluate', {
      contextId: extCtx.id,
      expression: 'globalThis.__vrcE2eIpc = [];',
    });

  const getE2eIpc = async () => {
    const r = await cdp.send('Runtime.evaluate', {
      contextId: extCtx.id,
      returnByValue: true,
      expression: 'globalThis.__vrcE2eIpc',
    });
    return r.result.value;
  };

  await shadowClick(page, '关闭');
  await page.waitForFunction(
    () => ![...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('HARD FACTS')),
    { timeout: 5000 },
  );
  await resetE2eIpc();
  const sameOriginFastMs = await page.evaluate(
    (cx, cy) =>
      new Promise((resolve) => {
        const host = [...document.body.children].find((el) => el.shadowRoot);
        const t0 = performance.now();
        const obs = new MutationObserver(() => {
          if (host?.shadowRoot?.textContent?.includes('开始 Vision LLM 解构')) {
            obs.disconnect();
            resolve(performance.now() - t0);
          }
        });
        obs.observe(host.shadowRoot, { childList: true, subtree: true, characterData: true });
        const el = document.getElementById('target');
        el.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            altKey: true,
            clientX: cx,
            clientY: cy,
          }),
        );
      }),
    Math.round(box.x + box.width / 2),
    Math.round(box.y + box.height / 2),
  );
  const sameOriginIpc = await getE2eIpc();
  const sameOriginSwImgCalls = sameOriginIpc.filter(
    (e) => e.type === 'ANALYZE_IMAGE_URL' || e.type === 'FETCH_IMAGE_BASE64',
  );
  check(
    `同源直读快速路径 confirm < 15 ms 且零 SW 抓图 IPC (实际 ${sameOriginFastMs.toFixed(1)}ms)`,
    sameOriginFastMs < 15 && sameOriginSwImgCalls.length === 0,
  );

  await page.evaluate((crossUrl) => {
    const im = document.createElement('img');
    im.id = 'cross-target';
    im.width = 400;
    im.style.display = 'block';
    im.src = crossUrl;
    document.body.appendChild(im);
  }, `http://127.0.0.1:${CROSS_PORT}/cross.jpg?v=1`);
  await page.waitForFunction(
    () => {
      const im = document.getElementById('cross-target');
      return Boolean(im && im.complete && im.naturalWidth > 0);
    },
    { timeout: 10000 },
  );
  const baseCrossFetches = crossImgFetchCount;
  await shadowClick(page, '关闭');
  await page.waitForFunction(
    () => ![...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('HARD FACTS')),
    { timeout: 5000 },
  );
  const crossImgEl = await page.$('#cross-target');
  const crossBox = await crossImgEl.boundingBox();
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const crossBoxScrolled = await crossImgEl.boundingBox();
  await resetE2eIpc();
  const crossColdMs = await page.evaluate(
    (cx, cy) =>
      new Promise((resolve) => {
        const host = [...document.body.children].find((el) => el.shadowRoot);
        const t0 = performance.now();
        const obs = new MutationObserver(() => {
          if (host?.shadowRoot?.textContent?.includes('开始 Vision LLM 解构')) {
            obs.disconnect();
            resolve(performance.now() - t0);
          }
        });
        obs.observe(host.shadowRoot, { childList: true, subtree: true, characterData: true });
        const el = document.getElementById('cross-target');
        el.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            altKey: true,
            clientX: cx,
            clientY: cy,
          }),
        );
      }),
    Math.round(crossBoxScrolled.x + crossBoxScrolled.width / 2),
    Math.round(crossBoxScrolled.y + crossBoxScrolled.height / 2),
  );
  const crossColdIpc = await getE2eIpc();
  const coldAnalyzeEntry = crossColdIpc.find((e) => e.type === 'ANALYZE_IMAGE_URL');
  check(
    `跨域冷图单次解码进 confirm < 50 ms 且仅轻量 IPC (${coldAnalyzeEntry?.resBytes ?? -1} B, ${crossColdMs.toFixed(1)}ms)`,
    Boolean(
      coldAnalyzeEntry &&
        coldAnalyzeEntry.ok &&
        coldAnalyzeEntry.hasImageToken &&
        !coldAnalyzeEntry.hasDataUrl &&
        coldAnalyzeEntry.resBytes < 30 * 1024 &&
        crossColdMs < 50 &&
        crossImgFetchCount === baseCrossFetches + 1,
    ),
  );

  const repeatDurations = [];
  for (let rIdx = 0; rIdx < 3; rIdx++) {
    await shadowClick(page, '关闭');
    await page.waitForFunction(
      () => ![...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('HARD FACTS')),
      { timeout: 5000 },
    );
    await resetE2eIpc();
    await page.evaluate(
      (cx, cy) => {
        const el = document.getElementById('cross-target');
        el.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            altKey: true,
            clientX: cx,
            clientY: cy,
          }),
        );
      },
      Math.round(crossBoxScrolled.x + crossBoxScrolled.width / 2),
      Math.round(crossBoxScrolled.y + crossBoxScrolled.height / 2),
    );
    await page.waitForFunction(
      () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('开始 Vision LLM 解构')),
      { timeout: 5000 },
    );
    const crossRepeatIpc = await getE2eIpc();
    const entry = crossRepeatIpc.find((e) => e.type === 'ANALYZE_IMAGE_URL');
    if (entry?.ok) repeatDurations.push(entry.durationMs);
  }
  const sortedRepeat = [...repeatDurations].sort((a, b) => a - b);
  const repeatMedianMs = sortedRepeat[Math.floor(sortedRepeat.length / 2)] ?? Infinity;
  check(
    `同图重复触发命中 SW 内存 LRU 缓存 (< 5 ms 且零重抓图, P50=${repeatMedianMs.toFixed(2)}ms)`,
    repeatDurations.length === 3 &&
      repeatMedianMs < 5 &&
      crossImgFetchCount === baseCrossFetches + 1,
  );

  const sseCallsBeforeTokenCompile = sseCalls;
  await shadowClick(page, '开始 Vision LLM 解构');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('JSON PROMPT')),
    { timeout: 15000 },
  );
  // Content-hash cache may legitimately serve identical bytes compiled earlier
  // (same fixture via another URL); either way the compile completed with zero
  // image re-downloads, which proves the imageToken zero-copy path executed.
  check(
    '跨域图凭 imageToken 零拷贝完成 Vision LLM 编译',
    crossImgFetchCount === baseCrossFetches + 1 &&
      (sseCalls === sseCallsBeforeTokenCompile || sseCalls === sseCallsBeforeTokenCompile + 1),
  );

  await shadowClick(page, '当前原图');
  const imgEditBeforeSourceRef = imageEditCalls;
  await shadowClick(page, '生成图片', 0);
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('已生成图片（1，已存入历史）')),
    { timeout: 10000 },
  );
  check('使用「当前原图」零拷贝垫图生图成功', imageEditCalls === imgEditBeforeSourceRef + 1);

  await cdp.send('Runtime.evaluate', {
    contextId: extCtx.id,
    awaitPromise: true,
    expression: `(async () => {
      for (let i = 0; i < 12; i++) {
        await chrome.runtime.sendMessage({
          type: 'ANALYZE_IMAGE_URL',
          url: 'http://127.0.0.1:${CROSS_PORT}/cross-lru.jpg?evict=' + i,
        });
      }
    })()`,
  });
  await shadowClick(page, '提取人物资产图');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('✓ 已提取人物资产图并存入资产库')),
    { timeout: 10000 },
  );
  check(
    'SW LRU 缓存淘汰后凭 srcUrl 透明重建图像提取人物资产图成功',
    crossImgFetchCount === baseCrossFetches + 2 && imageEditCalls === imgEditBeforeSourceRef + 2,
  );

  await shadowClick(page, '关闭');
  await page.waitForFunction(
    () => ![...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('JSON PROMPT')),
    { timeout: 5000 },
  );
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 2 });
  await page.keyboard.down('Alt');
  await page.keyboard.press('KeyQ');
  await page.keyboard.up('Alt');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('HARD FACTS')),
    { timeout: 5000 },
  );
  await shadowClick(page, '历史');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('解剖记录 (')),
    { timeout: 5000 },
  );
  await resetE2eIpc();
  const fetchesBeforeHistorySelect = crossImgFetchCount;
  await page.evaluate(() => {
    const host = [...document.body.children].find((el) => el.shadowRoot);
    const row = [...(host?.shadowRoot?.querySelectorAll('div.cursor-pointer') ?? [])].find((d) =>
      (d.textContent ?? '').includes('· 1 图'),
    );
    row?.click();
  });
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('已生成图片（1，已存入历史）')),
    { timeout: 5000 },
  );
  await new Promise((r) => setTimeout(r, 300));
  const historySelectIpc = await getE2eIpc();
  const historyAutoFetches = historySelectIpc.filter(
    (e) => e.type === 'FETCH_IMAGE_BASE64' || e.type === 'ANALYZE_IMAGE_URL',
  );
  check(
    '打开历史记录不再自动抓取原图（0 抓图 IPC），且按需可选「当前原图」生图',
    historyAutoFetches.length === 0 && crossImgFetchCount === fetchesBeforeHistorySelect,
  );

  await shadowClick(page, '当前原图');
  await shadowClick(page, '生成图片', 0);
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('已生成图片（2，已存入历史）')),
    { timeout: 10000 },
  );
  check('历史记录按需使用「当前原图」垫图生图成功', imageEditCalls === imgEditBeforeSourceRef + 3);

  await page.evaluate((svgUrl) => {
    const im = document.createElement('img');
    im.id = 'svg-target';
    im.width = 240;
    im.height = 160;
    im.style.display = 'block';
    im.src = svgUrl;
    document.body.appendChild(im);
  }, `http://127.0.0.1:${CROSS_PORT}/cross.svg`);
  await page.waitForFunction(
    () => {
      const im = document.getElementById('svg-target');
      return Boolean(im && im.complete && im.naturalWidth > 0);
    },
    { timeout: 10000 },
  );
  await shadowClick(page, '关闭');
  await page.waitForFunction(
    () => ![...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('JSON PROMPT')),
    { timeout: 5000 },
  );
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const svgBox = await (await page.$('#svg-target')).boundingBox();
  await page.evaluate(
    (cx, cy) => {
      const el = document.getElementById('svg-target');
      el.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          altKey: true,
          clientX: cx,
          clientY: cy,
        }),
      );
    },
    Math.round(svgBox.x + svgBox.width / 2),
    Math.round(svgBox.y + svgBox.height / 2),
  );
  await page.waitForFunction(
    () =>
      [...document.body.children].some(
        (el) =>
          el.shadowRoot &&
          el.shadowRoot.textContent.includes('240×160') &&
          el.shadowRoot.textContent.includes('开始 Vision LLM 解构'),
      ),
    { timeout: 10000 },
  );
  const sseCallsBeforeSvgCompile = sseCalls;
  await shadowClick(page, '开始 Vision LLM 解构');
  await page.waitForFunction(
    () => [...document.body.children].some((el) => el.shadowRoot && el.shadowRoot.textContent.includes('JSON PROMPT')),
    { timeout: 15000 },
  );
  check(
    '跨域 SVG 非位图格式通过 DOM 光栅化回退完成物理分析与编译',
    sseCalls === sseCallsBeforeSvgCompile + 1,
  );

  await resetE2eIpc();
  const v3Check = await worker.evaluate(async () => {
    const dbs = await indexedDB.databases();
    const meta = dbs.find((d) => d.name === 'vrc-history');
    return await new Promise((resolve) => {
      const req = indexedDB.open('vrc-history');
      req.onsuccess = () => {
        const db = req.result;
        const hasBlobs = db.objectStoreNames.contains('blobs');
        const tx = db.transaction(['records', 'assets', 'blobs'], 'readonly');
        const rAll = tx.objectStore('records').getAll();
        const aAll = tx.objectStore('assets').getAll();
        const bCount = tx.objectStore('blobs').count();
        tx.oncomplete = () => {
          db.close();
          const recs = rAll.result ?? [];
          const assets = aAll.result ?? [];
          const allRecsStripped = recs.every(
            (r) =>
              typeof r.colorFamily === 'string' &&
              typeof r.searchText === 'string' &&
              (r.generatedImages ?? []).every((g) => Boolean(g.blobId) && g.dataUrl === ''),
          );
          const allAssetsStripped = assets.every(
            (a) => typeof a.sortOrder === 'number' && Boolean(a.blobId) && a.dataUrl === '',
          );
          resolve({
            version: meta?.version ?? 0,
            hasBlobs,
            blobCount: bCount.result ?? 0,
            allRecsStripped,
            allAssetsStripped,
          });
        };
      };
    });
  });
  check(
    'IDB v3 元数据与二进制 Blob 物理分离（precomputed colorFamily/searchText + sortOrder 索引）',
    Boolean(
      v3Check.version >= 3 &&
        v3Check.hasBlobs &&
        v3Check.blobCount > 0 &&
        v3Check.allRecsStripped &&
        v3Check.allAssetsStripped,
    ),
  );
} catch (e) {
  results.push(['流程异常中断', false]);
  console.error('❌ 异常:', e);
  try {
    const page = (await browser.pages()).pop();
    if (page) await page.screenshot({ path: path.join(here, 'acceptance-fail.png') });
  } catch { /* ignore */ }
} finally {
  await browser.close();
  server.close();
  crossServer.close();
  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
  } catch { /* ignore */ }
}

const failed = results.filter(([, ok]) => !ok);
console.log(`\n===== 验收结果: ${results.length - failed.length}/${results.length} 通过 =====`);
process.exit(failed.length ? 1 : 0);
