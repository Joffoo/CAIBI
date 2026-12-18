<p align="center">
  <img src="./assets/logo-style-b.png" alt="传彩笔 CAIBI Logo" width="160" />
</p>

<h1 align="center">传彩笔 CAIBI</h1>

<p align="center">
  <strong>Chrome Asset & Image Breakdown Inspector</strong> · 常驻游标的视觉逆向工程与资产编译扩展（MV3）
</p>

<p align="center">
  <a href="#中文文档">中文</a> | <a href="#english-documentation">English</a>
</p>

---

## 中文文档

**传彩笔 CAIBI**（**C**hrome **A**sset & **I**mage **B**reakdown **I**nspector）是一款常驻浏览器游标的视觉逆向工程与资产编译 Chrome MV3 扩展。

悬停任意网页图片并按 **Alt + 右键**（或 **Alt + Q**，亦可在设置中开启悬浮 `[+]` 徽章），光标旁即刻弹出瑞士黑白机能风 HUD；也可点击扩展图标打开工作台，上传本地图片、拖拽文件或输入图片 URL 进行分析。

### 核心功能

1. **0-token 本地物理分析**（纯 Canvas，无外部依赖）
   - **五色板提取**：基于量化直方图 K-Means（`k=5×10` 迭代）提取精确 Hex 色值与面积占比，支持点击复制。
   - **画幅与构图参数**：计算最简整数宽高比与推荐 `--ar` 参数。
   - **明度直方图**：统计 Shadows / Midtones / Highlights 分布、σ 对比度与光调标签。
   - **零拷贝图像管线**：Service Worker 单次解码完成标准化（长边 ≤1024px，透明图保 PNG、其余转紧凑 JPEG/WebP）；同源图直读 <15 ms 且零 IPC，跨域图凭 `imageToken` 零拷贝引用，内存 LRU 让同图重复触发 P50 < 5 ms。
   - 触发后默认停留在**手动确认态**，不会自动消耗任何 API 额度。
2. **单步双输出视觉逆向编译**（OpenAI 兼容协议，单请求 + 流式渐进解锁）
   - **一次视觉 LLM 调用**同时输出按画面要素自由拆分的纯中文结构化 **JSON 提示词**（`json_prompt`）与高密度电报式无损压缩**精简提示词**（`short_prompt`）——采用精简正向指令减少规则噪音，涵盖主体外貌与辨识特征（自然语言肤色、不写名人姓名）、动作与遮挡支撑关系、摄影/光学/光影/色彩（将前端色板与明度转译为自然语言）以及**图内可见文字全量逐字抄录**（原文、字体、颜色与版面位置），并在压缩为 `short_prompt` 时只删虚词与跨键重复、完整保留所有视觉事实与可见文字，同时自检物理与动作关系避免畸形。
   - `aspect_ratio` 与 `画幅比例` 标签由程序依据原图尺寸确定性硬写入并规范化结合处标点，画幅比例统一留给程序处理。
   - **流式渐进解锁**：SSE 流式读取期间增量提取 JSON 字段，每闭合一个键值或 `short_prompt` 片段按 ~100 ms / rAF 节流推送给 HUD 渐进展示（500 chunks 渲染 ≤ 30 次），数秒内即可看到结构化字段持续浮现；流式期间随时取消，物理事实保留在待确认态。
   - **内容哈希编译缓存**：以 SHA-256（标准化图像字节）+ 视觉模型 + Prompt 规范哈希为键持久化于扩展域 IndexedDB——同图重复编译 **< 5 ms** 瞬时呈现且零 LLM 请求（toast 提示命中缓存）；一键「↻ 强制重新编译」绕过缓存并覆盖写回；切模型/升级提示词规范自动按新键隔离。
   - 支持内联编辑 JSON 与精简提示词，以及复制或下载 **Obsidian Markdown** 笔记（含 YAML frontmatter）。
3. **可选生图、网关能力自学习缓存与全局人物资产库**
   - 在设置中填写可选生图模型后，可在待确认态直接提取 **50/50 人物资产图**或**漫转真人资产图**，也可在工作区基于 JSON 提示词或精简提示词生图。
   - **网关能力自学习缓存**：按 `(baseUrl, model, hasRef)` 在 `chrome.storage.session`（24h 过期）记住每个网关已验证的路由（版本前缀、`response_format: json_object` 支持、生图端点与 `modalities` 形态）——第 2 次生图起**仅 1 次 HTTP 请求直达**，零冗余多 MB 垫图上传；缓存路由返回 400/404/405/501 自动失效并无缝回退完整多端点探测链（`/images/edits` → `/chat/completions` 多模态/SSE → `/images/generations`）。
   - SSE 生图响应通过 `ReadableStream` 逐行流式解析并即时抽取 `images`/多模态内容块/内嵌 Data URL，不再整包缓冲。
4. **全局 IndexedDB 历史库与虚拟化 UI**
   - 后台 Service Worker 统一维护扩展域 IndexedDB（`vrc-history` v4：`records` / `assets` / `blobs` / `compile_cache`），**元数据与二进制 Blob 物理分离**、分页加载——500 条 × 20 图压测稳定不触发 IPC 上限。
   - 历史抽屉三标签页（解剖记录/生成图片/人物资产）全部**虚拟滚动**，仅挂载可视区 ±5 行；支持关键词与 12 色系筛选、拖拽重排、二次确认删除、行内重命名、一键恢复历史工作区、批量导出 `.md` 与二次确认清空。
   - 悬浮徽章 `mouseover` 命中检测收敛至 rAF 帧节流（强制重排 ≤1 次/帧）+ 元素解析 WeakMap 缓存；内容脚本仅 5.2 KB 懒加载存根，未触发前不挂载任何 HUD。

### 性能基准（First Principles 优化前后）

内置基准套件（`npm run test:perf`，真实 Chrome + mock 网关）对每项优化做回归验收：

| 指标 | 优化前 | 优化后 |
| --- | --- | --- |
| Content Script 体积（懒加载存根） | 262.3 KB | **5.2 KB** |
| 60 条历史记录打开 P50 | 1837 ms | **~65 ms** |
| 500 条 × 20 图压测 | IPC 上限崩溃风险 | **ok**（`ipcLimitExceeded=false`） |
| 编译 HTTP 请求数 | 2（串行双 Agent） | **1**（单步双输出） |
| 500 chunks 期间 Shadow DOM 渲染次数 | 179 | **28**（目标 ≤30） |
| 端口进度消息数 | 502 | **25**（~100 ms 节流） |
| 同图重复编译 | 重新调 LLM | **< 5 ms** 缓存直出 |
| 连续第 2 次生图 HTTP | 2 次（含 404 盲探） | **1 次**（网关能力缓存） |

### 技术栈

- [WXT](https://wxt.dev) 0.19（Vite 底座，MV3）+ React 18 + TypeScript strict
- Tailwind CSS 3，经 `cssInjectionMode: 'ui'` 注入 **Shadow DOM**（`vrc-hud`），与宿主页面样式完全隔离
- `idb` 封装扩展域全局 IndexedDB（`vrc-history` v4）；`chrome.storage.local`（`vrc_settings`）存 BYOK 设置；`chrome.storage.session`（`vrc_gateway_capabilities`）存网关能力缓存（24h TTL）
- 流式编译经 `chrome.runtime.Port`（`vrc-compile`）+ 15s 保活心跳稳定传输；编译/生图缓存键使用 WebCrypto SHA-256
- CORS 代理：后台 Service Worker 以 `host_permissions: <all_urls>` 抓图，单次解码经 `OffscreenCanvas` 标准化后凭 `imageToken` 零拷贝复用

### 开发与构建

```bash
npm install        # 安装依赖并自动执行 wxt prepare 生成类型
npm run dev        # 开发模式（自动打开浏览器 + HMR）
npm run build      # 生产构建 → .output/chrome-mv3/
npm run zip        # 打包 zip（商店发布用）
npm run typecheck  # tsc --noEmit 全量类型检查
npm run test:e2e   # 启动真实 Chrome 运行 Puppeteer 端到端验收测试（54 项）
npm run test:perf  # 性能基准套件（bundle/物理分析/历史库/编译流式/生图全链路）
```

### 加载到 Chrome

1. 执行 `npm run build`，生成 `.output/chrome-mv3/` 目录；
2. 打开 `chrome://extensions`，开启右上角**开发者模式**；
3. 点击**加载已解压的扩展程序**，选择 `.output/chrome-mv3`；
4. 悬停图片按 **Alt + 右键** / **Alt + Q**，或右键图片选择**传彩笔 CAIBI · 视觉逆向解剖**，或点击工具栏图标打开工作台；
5. 打开**设置**，填入 OpenAI 兼容 **Base URL**、**API Key** 与必填的**视觉模型名**（支持点击**拉取模型**从 `/models` 自动获取），按需选配**生图模型**与触发方式。

### 目录结构

```
src/
├── assets/content.css              # Tailwind 入口与自定义滚动条样式
├── public/icon-{16,48,128}.png     # 扩展图标
├── entrypoints/
│   ├── background.ts               # CORS 抓图代理、右键菜单、Port 流式编译（含缓存）、生图转发与 IndexedDB 读写
│   ├── badge.ts                    # 悬浮 [+] 徽章（rAF 帧节流命中检测 + WeakMap 解析缓存）
│   ├── content.ts                  # 懒加载存根：触发器 + 按需挂载 HUD
│   ├── content/context-shim.ts     # 主世界上下文桥接
│   ├── content/triggers.ts         # Alt+右键 / Alt+Q / 悬浮徽章触发器
│   └── hud.tsx                     # HUD React 应用（Shadow DOM 挂载与生命周期清理）
├── components/
│   ├── HudApp.tsx                  # HUD 状态机、拖拽与视口钳制、流式进度合帧
│   ├── HudWorkspace.tsx            # 结果工作区（memo 化；标签、资产提取、垫图栏、强制重编译与 Markdown 导出）
│   ├── ImageGenPanel.tsx           # 生图面板（触发、放大预览、下载与存入资产库）
│   ├── PhysicsBar.tsx              # Hard Facts Bar（尺寸、宽高比、--ar、五色板、明度直方图）
│   ├── HistoryDrawer.tsx           # 历史抽屉（三标签虚拟滚动、筛选、批量导出与资产库管理）
│   ├── SettingsModal.tsx           # OpenAI 兼容 BYOK 设置与模型拉取
│   └── ui.tsx                      # 公共基础组件（BlobImage、ConfirmDeleteButton 等）
├── services/
│   ├── promptSpec.ts               # 单步双输出视觉反推 System Prompt（精简正向版 + 电报式无损压缩）
│   ├── visionCompiler.ts           # 单请求流式视觉编译、增量 JSON 字段提取、记录规范化与缓存编排
│   ├── imageGenerator.ts           # 生图多端点回退、能力缓存直击与 SSE 流式响应解析
│   ├── gatewayCapabilities.ts      # 网关能力自学习缓存（chrome.storage.session，24h TTL）
│   ├── compileCache.ts             # 内容哈希编译缓存键构建与读写编排（SHA-256）
│   ├── swImagePipeline.ts          # SW 单次解码标准化、imageToken 零拷贝与内存 LRU
│   ├── db.ts                       # IndexedDB v4 CRUD（元数据/Blob 分离）、色系分类与 Obsidian Markdown 导出
│   └── settings.ts                 # chrome.storage.local 读写与配置归一化
└── utils/
    ├── imagePhysics.ts             # 量化 K-Means 色板、比例化简与明度直方图分析
    ├── base64.ts                   # ArrayBuffer 转 Base64 与扩展名推断
    ├── clipboard.ts                # 剪贴板复制与回退
    └── types.ts                    # 领域类型与默认设置
```

---

## English Documentation

**CAIBI** (**C**hrome **A**sset & **I**mage **B**reakdown **I**nspector) is a cursor-resident visual reverse-engineering and asset-compiling Chrome MV3 extension.

Hover over any web image and press **Alt + Right-Click** (or **Alt + Q**, with an optional floating `[+]` badge) to pop up a Swiss brutalist HUD next to your cursor. You can also click the toolbar icon to upload local images, drag-and-drop files, or analyze an image URL directly.

### Core Features

1. **0-Token Local Physics Analysis** (pure Canvas, zero external dependencies)
   - **5-Color Palette**: Extracts exact Hex values and area percentages via quantized-histogram K-Means (`k=5×10` iterations) with one-click copy.
   - **Aspect Ratio**: Computes the simplified integer ratio and recommended `--ar` flag.
   - **Luminance Profile**: Measures Shadows / Midtones / Highlights distribution, contrast σ, and lighting key tag.
   - **Zero-copy image pipeline**: the Service Worker standardizes images in a single decode pass (long edge ≤1024px, alpha-preserving PNG, otherwise compact JPEG/WebP); same-origin images read directly in <15 ms with zero IPC, cross-origin images are referenced by `imageToken`, and an in-memory LRU makes repeated triggers P50 < 5 ms.
   - Always stops at a **manual confirmation state** so no LLM tokens are spent without explicit action.
2. **Single-Step Dual-Output Vision Compilation** (OpenAI-compatible API, one request + progressive streaming)
   - **One vision LLM call** outputs both a freely structured flat Chinese **JSON prompt** (`json_prompt`) and a lossless telegraphic **short prompt** (`short_prompt`) — using concise, positive instructions that cut rule bloat while covering subject identity/features (natural-language skin tone, no celebrity names), poses and spatial/occlusion relations, camera/lighting/color (translating Canvas physics into natural language), and **full verbatim transcription of all visible in-image text** (wording, font style, color, and layout position), compressing `short_prompt` by dropping only particles and cross-key duplicates while self-checking physical/spatial relations against deformities.
   - `aspect_ratio` and the `画幅比例` tag are deterministically hard-written and junction-normalized by code, leaving ratio handling to the app.
   - **Progressive streaming unlock**: incremental JSON field extraction during SSE reads, pushed to the HUD at a ~100 ms / rAF throttle (≤30 renders per 500 chunks) so structured fields surface within seconds; cancellable at any time with physics facts preserved.
   - **Content-hash compile cache**: keyed by SHA-256(standardized image bytes) + vision model + prompt-spec hash, persisted in extension-origin IndexedDB — repeated compiles of the same image return in **< 5 ms** with zero LLM calls (a toast confirms the cache hit); a one-click **↻ Force Recompile** bypasses the cache and overwrites it; switching models or upgrading the prompt spec automatically isolates new keys.
   - Inline editing of JSON and short prompts, plus **Obsidian Markdown** copy/download with YAML frontmatter.
3. **Optional Image Generation, Gateway Capability Cache & Character Asset Library**
   - Configure an optional image generation model in Settings to extract **50/50 character sheets** or **anime-to-real character sheets** directly, or generate images from either prompt block.
   - **Gateway capability cache**: per `(baseUrl, model, hasRef)` in `chrome.storage.session` (24h TTL) the extension remembers each gateway's verified route (version prefix, `response_format: json_object` support, image-gen endpoint and `modalities` shape) — the 2nd consecutive generation sends **exactly 1 HTTP request** with zero redundant multi-MB uploads; a cached route answering 400/404/405/501 self-invalidates and seamlessly re-runs the full fallback chain (`/images/edits` → `/chat/completions` multimodal/SSE → `/images/generations`).
   - SSE image-gen responses are parsed line-by-line via `ReadableStream` with immediate extraction of `images`/multimodal blocks/embedded data URLs — no whole-body buffering.
4. **Global Extension-Origin IndexedDB History & Virtualized UI**
   - Maintained centrally by the background Service Worker (`vrc-history` v4: `records` / `assets` / `blobs` / `compile_cache`) with **metadata/binary blob separation** and pagination — a 500-record × 20-image stress test stays under the IPC limit.
   - All three history-drawer tabs (records/generated/assets) are **virtualized** (only the visible window ±5 rows mounts); keyword + 12-color-family filtering, drag-to-reorder, two-step deletes, inline rename, one-click workspace restoration, batch `.md` export, and two-step clear confirmation all keep working.
   - The floating badge hit-testing is rAF-frame-throttled (≤1 forced reflow per frame) with a WeakMap resolution cache; the content script is a 5.2 KB lazy stub that mounts nothing until triggered.

### Performance Benchmark (before → after the First-Principles pass)

A bundled benchmark suite (`npm run test:perf`, real Chrome + mock gateway) regression-tests every optimization:

| Metric | Before | After |
| --- | --- | --- |
| Content script size (lazy stub) | 262.3 KB | **5.2 KB** |
| 60-record history open P50 | 1837 ms | **~65 ms** |
| 500-record × 20-image stress test | IPC limit crash risk | **ok** (`ipcLimitExceeded=false`) |
| Compile HTTP requests | 2 (serial 2-agent) | **1** (single-step dual-output) |
| Shadow DOM renders per 500 chunks | 179 | **28** (target ≤30) |
| Port progress messages | 502 | **25** (~100 ms throttle) |
| Re-compiling the same image | fresh LLM call | **< 5 ms** cache hit |
| 2nd consecutive image generation | 2 requests (404 probing) | **1 request** (gateway cache) |

### Tech Stack

- [WXT](https://wxt.dev) 0.19 (Vite-based, MV3) + React 18 + TypeScript strict
- Tailwind CSS 3 injected into **Shadow DOM** (`vrc-hud`) via `cssInjectionMode: 'ui'` for full style isolation
- `idb` for extension-origin IndexedDB (`vrc-history` v4); `chrome.storage.local` (`vrc_settings`) for BYOK settings; `chrome.storage.session` (`vrc_gateway_capabilities`) for the 24h gateway capability cache
- Streaming compilation over `chrome.runtime.Port` (`vrc-compile`) with a 15s keepalive heartbeat; WebCrypto SHA-256 for cache keys
- Background Service Worker CORS proxy (`host_permissions: <all_urls>`) with single-decode `OffscreenCanvas` standardization and zero-copy `imageToken` reuse

### Development & Build

```bash
npm install        # Install dependencies and run wxt prepare
npm run dev        # Start dev mode with HMR
npm run build      # Production build → .output/chrome-mv3/
npm run zip        # Package zip for Chrome Web Store
npm run typecheck  # Run tsc --noEmit
npm run test:e2e   # Run Puppeteer end-to-end acceptance suite in Chrome (54 checks)
npm run test:perf  # Performance benchmark suite (bundle/physics/history/compile/image-gen)
```

### Load into Chrome

1. Run `npm run build` to generate `.output/chrome-mv3/`;
2. Open `chrome://extensions` and enable **Developer mode**;
3. Click **Load unpacked** and select `.output/chrome-mv3`;
4. Hover any image and press **Alt + Right-Click** / **Alt + Q**, use the context menu **传彩笔 CAIBI · 视觉逆向解剖**, or click the extension icon;
5. Open **Settings** and configure your OpenAI-compatible **Base URL**, **API Key**, and required **Vision Model** (or click **Fetch Models** via `/models`), plus optional **Image Gen** settings and trigger mode.

### Directory Structure

```
src/
├── assets/content.css              # Tailwind entry and custom scrollbar styles
├── public/icon-{16,48,128}.png     # Extension icons
├── entrypoints/
│   ├── background.ts               # CORS image proxy, context menu, Port streaming (cached), image gen relay & IndexedDB
│   ├── badge.ts                    # Floating [+] badge (rAF-throttled hit-testing + WeakMap resolution cache)
│   ├── content.ts                  # Lazy stub: triggers + on-demand HUD mounting
│   ├── content/context-shim.ts     # Main-world context bridge
│   ├── content/triggers.ts         # Alt+RightClick / Alt+Q / floating badge triggers
│   └── hud.tsx                     # HUD React app (Shadow DOM mounting and lifecycle cleanup)
├── components/
│   ├── HudApp.tsx                  # HUD state machine, dragging & viewport clamping, streamed-progress coalescing
│   ├── HudWorkspace.tsx            # Workspace (memoized; tags, character extraction, ref bar, force-recompile & MD export)
│   ├── ImageGenPanel.tsx           # Collapsible image generation panel
│   ├── PhysicsBar.tsx              # Hard Facts Bar (dimensions, ratio, --ar, 5-color palette, luminance)
│   ├── HistoryDrawer.tsx           # History drawer (3 virtualized tabs, filtering, batch export & asset library)
│   ├── SettingsModal.tsx           # OpenAI-compatible BYOK settings & model picker
│   └── ui.tsx                      # Shared UI primitives (BlobImage, ConfirmDeleteButton, etc.)
├── services/
│   ├── promptSpec.ts               # Single-step dual-output vision system prompt (streamlined positive spec + lossless telegraphic compression)
│   ├── visionCompiler.ts           # Single-request streaming compilation, incremental JSON extraction, normalization & cache orchestration
│   ├── imageGenerator.ts           # Image gen multi-endpoint fallback, capability-cache fast path & SSE stream parsing
│   ├── gatewayCapabilities.ts      # Gateway capability cache (chrome.storage.session, 24h TTL)
│   ├── compileCache.ts             # Content-hash compile cache key building & persistence (SHA-256)
│   ├── swImagePipeline.ts          # SW single-decode standardization, zero-copy imageToken & in-memory LRU
│   ├── db.ts                       # IndexedDB v4 CRUD (metadata/blob separation), color family classifier & Obsidian exporter
│   └── settings.ts                 # chrome.storage.local persistence & normalization
└── utils/
    ├── imagePhysics.ts             # Quantized K-Means palette, ratio simplification & luminance histogram
    ├── base64.ts                   # ArrayBuffer-to-Base64 & extension inference
    ├── clipboard.ts                # Clipboard copy with fallback
    └── types.ts                    # Domain types & default settings
```
