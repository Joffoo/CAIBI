import { useCallback, useEffect, memo, useRef, useState } from 'react';
import type {
  CharacterAsset,
  ExtensionSettings,
  GeneratedImage,
  GeneratedImageSource,
  HistoryRecord,
  OpenHudDetail,
} from '../utils/types';
import { DEFAULT_SETTINGS } from '../utils/types';
import {
  analyzeImageAndThumbnail,
  extractPhysicsAndThumbnailFromElement,
} from '../utils/imagePhysics';
import {
  analyzeImageUrlViaBackground,
  compileViaPort,
  fetchImagePayload,
  normalizeCompiledResult,
  type CompileProgress,
  type PartialCompileSnapshot,
} from '../services/visionCompiler';
import {
  ANIME_TO_REAL_CHARACTER_SHEET_PROMPT,
  CHARACTER_SHEET_EXTRACT_PROMPT,
  generateImageViaBackground,
  isImageGenConfigured,
} from '../services/imageGenerator';
import {
  addAsset,
  addRecord,
  appendGeneratedImage,
  deleteAsset,
  deleteGeneratedImage,
  listAssets,
  reorderAssets,
  updateAsset,
  uuid,
} from '../services/db';
import { loadSettings, watchSettings } from '../services/settings';
import { PhysicsBar } from './PhysicsBar';
import { HudWorkspace } from './HudWorkspace';
import { HistoryDrawer } from './HistoryDrawer';
import { SettingsModal } from './SettingsModal';
import { ExtractedAssetPreview } from './ui';

type Status = 'idle' | 'fetching' | 'physics' | 'confirm' | 'compiling' | 'ready' | 'error';

const HUD_WIDTH = 480;
const HUD_HEIGHT = 640;

function isDomOnlyImageUrl(url: string): boolean {
  return /^blob:/i.test(url) || /\.svg(?:$|[?#])|^data:image\/svg\+xml/i.test(url);
}

function resolveAbsoluteUrl(src: string): string {
  try {
    return new URL(src, location.href).toString();
  } catch {
    return src;
  }
}

export function HudApp({
  onRegisterOpen,
}: {
  onRegisterOpen?: (handler: ((detail: OpenHudDetail) => void) | null) => void;
} = {}) {
  const [settings, setSettings] = useState<ExtensionSettings>(DEFAULT_SETTINGS);
  const [visible, setVisible] = useState(false);
  const [pos, setPos] = useState({ x: 80, y: 80 });
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState('');
  const [record, setRecord] = useState<HistoryRecord | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toast, setToast] = useState('');
  const [progress, setProgress] = useState<CompileProgress>({ phase: 'connecting', chars: 0 });
  const [elapsedSec, setElapsedSec] = useState(0);
  const [assets, setAssets] = useState<CharacterAsset[]>([]);
  const [assetsLoaded, setAssetsLoaded] = useState(false);
  const [extractingMode, setExtractingMode] = useState<'standard' | 'anime2real' | null>(null);
  const [extractedAsset, setExtractedAsset] = useState<CharacterAsset | null>(null);
  const [extractError, setExtractError] = useState('');
  const [sourceDataUrl, setSourceDataUrl] = useState<string | null>(null);
  const [sourceImageToken, setSourceImageToken] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [dragOver, setDragOver] = useState(false);

  const dataUrlRef = useRef<string | null>(null);
  const imageTokenRef = useRef<string | null>(null);
  const assetsLoadedRef = useRef(false);
  const assetsPromiseRef = useRef<Promise<CharacterAsset[]> | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimer = useRef<number | null>(null);
  const elapsedTimer = useRef<number | null>(null);
  const cancelCompileRef = useRef<(() => void) | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const jobIdRef = useRef(0);
  const pendingProgressRef = useRef<CompileProgress | null>(null);
  const progressRafRef = useRef<number | null>(null);

  const stopTimersAndStream = useCallback(() => {
    if (elapsedTimer.current) {
      clearInterval(elapsedTimer.current);
      elapsedTimer.current = null;
    }
    if (progressRafRef.current !== null) {
      cancelAnimationFrame(progressRafRef.current);
      progressRafRef.current = null;
    }
    pendingProgressRef.current = null;
    if (cancelCompileRef.current) {
      const fn = cancelCompileRef.current;
      cancelCompileRef.current = null;
      fn();
    }
  }, []);

  /**
   * Coalesce streaming progress pushes into one render per animation frame so
   * per-token port messages never trigger full <HudApp> re-renders.
   */
  const scheduleProgress = useCallback((jobId: number, p: CompileProgress) => {
    pendingProgressRef.current = p;
    if (progressRafRef.current !== null) return;
    const flush = () => {
      progressRafRef.current = null;
      if (jobIdRef.current !== jobId) return;
      const latest = pendingProgressRef.current;
      pendingProgressRef.current = null;
      if (latest) setProgress(latest);
    };
    // Hidden pages stall rAF; fall back to a direct commit so progress stays live.
    if (typeof document !== 'undefined' && document.hidden) {
      flush();
      return;
    }
    progressRafRef.current = requestAnimationFrame(flush);
  }, []);

  const ensureAssetsLoaded = useCallback(async () => {
    if (assetsLoadedRef.current) return;
    if (!assetsPromiseRef.current) {
      assetsPromiseRef.current = listAssets(100)
        .then((list) => {
          assetsLoadedRef.current = true;
          setAssets(list);
          setAssetsLoaded(true);
          return list;
        })
        .catch((err) => {
          assetsPromiseRef.current = null;
          throw err;
        });
    }
    await assetsPromiseRef.current;
  }, []);

  useEffect(() => {
    loadSettings().then(setSettings);
    const unwatch = watchSettings(setSettings);
    return () => {
      unwatch();
      if (toastTimer.current) clearTimeout(toastTimer.current);
      dragCleanupRef.current?.();
      stopTimersAndStream();
    };
  }, [stopTimersAndStream]);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 1800);
  }, []);

  const clampPos = useCallback((x: number, y: number) => {
    const w = Math.min(HUD_WIDTH, window.innerWidth - 16);
    const maxX = Math.max(8, window.innerWidth - w - 8);
    const maxY = Math.max(8, window.innerHeight - 120);
    return {
      x: Math.max(8, Math.min(x, maxX)),
      y: Math.max(8, Math.min(y, maxY)),
    };
  }, []);

  const handleSaveAsset = useCallback(
    async ({ name, dataUrl, prompt }: { name: string; dataUrl: string; prompt: string }) => {
      const asset: CharacterAsset = {
        id: uuid(),
        createdAt: Date.now(),
        name,
        dataUrl,
        prompt,
        sourceUrl: record?.srcUrl,
      };
      await addAsset(asset);
      if (assetsLoadedRef.current) {
        setAssets((prev) => [asset, ...prev.filter((a) => a.id !== asset.id)]);
      } else {
        assetsPromiseRef.current = null;
        await ensureAssetsLoaded();
      }
      notify('✓ 已存入全局人物资产库');
    },
    [ensureAssetsLoaded, notify, record?.srcUrl],
  );

  const handleDeleteAsset = useCallback(
    async (id: string) => {
      await deleteAsset(id);
      setAssets((prev) => prev.filter((a) => a.id !== id));
      setExtractedAsset((prev) => (prev?.id === id ? null : prev));
      notify('✓ 已删除人物资产');
    },
    [notify],
  );

  const handleToggleStarAsset = useCallback(
    async (id: string) => {
      const target = assets.find((a) => a.id === id);
      if (!target) return;
      const nextStarred = !target.starred;
      let nextList: CharacterAsset[];
      if (nextStarred) {
        const updated = { ...target, starred: true };
        nextList = [updated, ...assets.filter((a) => a.id !== id)];
      } else {
        nextList = assets.map((a) => (a.id === id ? { ...a, starred: false } : a));
      }
      const normalized = nextList.map((a, idx) => ({ ...a, sortOrder: idx }));
      setAssets(normalized);
      await updateAsset(id, { starred: nextStarred });
      if (nextStarred) {
        await reorderAssets(normalized.map((a) => a.id));
      }
      notify(nextStarred ? '★ 已加星并置顶到最前' : '☆ 已取消星标');
    },
    [assets, notify],
  );

  const handleRenameAsset = useCallback(
    async (id: string, name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      setAssets((prev) => prev.map((a) => (a.id === id ? { ...a, name: trimmed } : a)));
      await updateAsset(id, { name: trimmed });
      notify('✓ 已重命名人物资产');
    },
    [notify],
  );

  const handleReorderAssets = useCallback(async (orderedIds: string[]) => {
    setAssets((prev) => {
      const map = new Map(prev.map((a) => [a.id, a]));
      const reordered = orderedIds
        .map((id) => map.get(id))
        .filter((a): a is CharacterAsset => Boolean(a));
      const remaining = prev.filter((a) => !orderedIds.includes(a.id));
      return [...reordered, ...remaining].map((a, idx) => ({ ...a, sortOrder: idx }));
    });
    await reorderAssets(orderedIds);
  }, []);

  const handleGeneratedImage = useCallback(
    async (
      recordId: string,
      img: { dataUrl: string; prompt: string; referenceSummary: string; source: GeneratedImageSource },
    ) => {
      const image: GeneratedImage = { id: uuid(), createdAt: Date.now(), ...img };
      const updated = await appendGeneratedImage(recordId, image);
      if (!updated) {
        notify('✗ 生成图片未能写入历史记录（记录可能已被删除）');
        return;
      }
      setRecord((prev) =>
        prev && prev.id === recordId ? { ...prev, generatedImages: updated.generatedImages } : prev,
      );
    },
    [notify],
  );

  const handleDeleteGeneratedImage = useCallback(
    async (recordId: string, imageId: string) => {
      const updated = await deleteGeneratedImage(recordId, imageId);
      setRecord((prev) =>
        prev && prev.id === recordId
          ? {
              ...prev,
              generatedImages: updated
                ? updated.generatedImages
                : (prev.generatedImages ?? []).filter((g) => g.id !== imageId),
            }
          : prev,
      );
      notify(updated ? '✓ 已删除该生成图片' : '✗ 删除失败（记录不存在）');
    },
    [notify],
  );

  const setSourceState = useCallback((url: string | null, token: string | null = null) => {
    dataUrlRef.current = url;
    imageTokenRef.current = token;
    setSourceDataUrl(url);
    setSourceImageToken(token);
  }, []);

  const ensureRasterDataUrl = useCallback(async (srcUrl: string, jobId: number): Promise<string> => {
    if (dataUrlRef.current) return dataUrlRef.current;
    const fetched = await fetchImagePayload(srcUrl);
    if (jobIdRef.current !== jobId) throw new Error('已取消');
    let rasterDataUrl = fetched.dataUrl;
    if (!/^data:image\/(jpeg|jpg|png|webp|gif);base64,/i.test(fetched.dataUrl)) {
      const converted = await analyzeImageAndThumbnail(
        fetched.dataUrl,
        fetched.width,
        fetched.height,
        256,
      );
      if (jobIdRef.current !== jobId) throw new Error('已取消');
      rasterDataUrl = converted.rasterDataUrl;
    }
    setSourceState(rasterDataUrl, imageTokenRef.current);
    return rasterDataUrl;
  }, [setSourceState]);

  const runPhysicsConfirm = useCallback(
    async (
      rawDataUrl: string,
      srcUrl: string,
      jobId: number,
      width?: number,
      height?: number,
    ) => {
      setStatus('physics');
      const { physics, thumbnail, rasterDataUrl } = await analyzeImageAndThumbnail(
        rawDataUrl,
        width,
        height,
        256,
      );
      if (jobIdRef.current !== jobId) return;

      setSourceState(rasterDataUrl, null);
      const baseRec: HistoryRecord = {
        id: uuid(),
        createdAt: Date.now(),
        srcUrl,
        pageUrl: location.href,
        pageTitle: document.title,
        thumbnail,
        physics,
        result: null,
      };
      setRecord(baseRec);
      setStatus('confirm');
    },
    [setSourceState],
  );

  const analyzeUrl = useCallback(
    async (srcUrl: string, jobId: number) => {
      setStatus('fetching');
      try {
        if (isDomOnlyImageUrl(srcUrl)) {
          const fetched = await fetchImagePayload(srcUrl);
          if (jobIdRef.current !== jobId) return;
          await runPhysicsConfirm(fetched.dataUrl, srcUrl, jobId, fetched.width, fetched.height);
          return;
        }
        const analyzed = await analyzeImageUrlViaBackground(srcUrl);
        if (jobIdRef.current !== jobId) return;
        if (analyzed.needsDomRasterize && analyzed.dataUrl) {
          await runPhysicsConfirm(analyzed.dataUrl, srcUrl, jobId);
          return;
        }
        if (!analyzed.imageToken || !analyzed.physics || !analyzed.thumbnail) {
          throw new Error('图像分析结果无效');
        }
        setSourceState(null, analyzed.imageToken);
        const baseRec: HistoryRecord = {
          id: uuid(),
          createdAt: Date.now(),
          srcUrl,
          pageUrl: location.href,
          pageTitle: document.title,
          thumbnail: analyzed.thumbnail,
          physics: analyzed.physics,
          result: null,
        };
        setRecord(baseRec);
        setStatus('confirm');
      } catch (e) {
        if (jobIdRef.current !== jobId) return;
        setStatus('error');
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [runPhysicsConfirm, setSourceState],
  );

  const handleAnalyzeUrlInput = useCallback(() => {
    const trimmed = urlInput.trim();
    if (!trimmed) {
      notify('请输入图片 URL');
      return;
    }
    const jobId = ++jobIdRef.current;
    stopTimersAndStream();
    setRecord(null);
    setError('');
    setExtractedAsset(null);
    setExtractError('');
    setExtractingMode(null);
    setSourceState(null, null);
    void analyzeUrl(trimmed, jobId);
  }, [analyzeUrl, notify, setSourceState, stopTimersAndStream, urlInput]);

  const analyzeLocalFile = useCallback(
    (file: File) => {
      if (!file.type.startsWith('image/')) {
        notify('请拖入或选择图片文件');
        return;
      }
      const jobId = ++jobIdRef.current;
      stopTimersAndStream();
      setRecord(null);
      setError('');
      setExtractedAsset(null);
      setExtractError('');
      setExtractingMode(null);
      setSourceState(null, null);
      setStatus('physics');

      const reader = new FileReader();
      reader.onload = () => {
        if (jobIdRef.current !== jobId) return;
        const result = typeof reader.result === 'string' ? reader.result : '';
        if (!result) {
          setStatus('error');
          setError('无法读取本地图片文件');
          return;
        }
        runPhysicsConfirm(result, '', jobId).catch((err) => {
          if (jobIdRef.current !== jobId) return;
          setStatus('error');
          setError(err instanceof Error ? err.message : String(err));
        });
      };
      reader.onerror = () => {
        if (jobIdRef.current !== jobId) return;
        setStatus('error');
        setError('读取本地图片失败');
      };
      reader.readAsDataURL(file);
    },
    [notify, runPhysicsConfirm, setSourceState, stopTimersAndStream],
  );

  const handleLocalFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      analyzeLocalFile(file);
    },
    [analyzeLocalFile],
  );

  const openHud = useCallback(
    async (d: OpenHudDetail) => {
      const jobId = ++jobIdRef.current;
      stopTimersAndStream();
      setVisible(true);
      setHistoryOpen(false);
      setSettingsOpen(false);
      const w = Math.min(HUD_WIDTH, window.innerWidth - 16);
      setPos(clampPos((d.x ?? window.innerWidth / 2 - w / 2) + 16, (d.y ?? 80) + 16));
      setRecord(null);
      setError('');
      setExtractedAsset(null);
      setExtractError('');
      setExtractingMode(null);
      setSourceState(null, null);

      const srcUrl = d.srcUrl;
      if (!srcUrl) {
        if (d.fromAction) {
          setStatus('idle');
        } else {
          setStatus('error');
          setError('未捕获到图像 URL — 请将光标悬停在图片上再按 Alt+右键 / Alt+Q');
        }
        return;
      }

      if (
        d.targetEl instanceof HTMLImageElement &&
        d.targetEl.complete &&
        d.targetEl.naturalWidth > 0 &&
        resolveAbsoluteUrl(d.targetEl.currentSrc || d.targetEl.src) === srcUrl
      ) {
        try {
          const { physics, thumbnail } = extractPhysicsAndThumbnailFromElement(d.targetEl, 256);
          if (jobIdRef.current !== jobId) return;
          if (/^data:image\/(jpeg|jpg|png|webp|gif);base64,/i.test(srcUrl)) {
            setSourceState(srcUrl, null);
          }
          const baseRec: HistoryRecord = {
            id: uuid(),
            createdAt: Date.now(),
            srcUrl,
            pageUrl: location.href,
            pageTitle: document.title,
            thumbnail,
            physics,
            result: null,
          };
          setRecord(baseRec);
          setStatus('confirm');
          return;
        } catch {
        }
      }

      await analyzeUrl(srcUrl, jobId);
    },
    [analyzeUrl, clampPos, setSourceState, stopTimersAndStream],
  );

  const startCompile = useCallback(async (force = false) => {
    if (!record) return;
    const jobId = ++jobIdRef.current;
    stopTimersAndStream();
    setError('');
    setProgress({ phase: 'connecting', chars: 0 });
    setElapsedSec(0);

    try {
      let dataUrl = dataUrlRef.current;
      const imageToken = imageTokenRef.current;
      const srcUrl = record.srcUrl;
      if (!dataUrl) {
        if (!imageToken && !srcUrl) {
          if (record.thumbnail) {
            dataUrl = record.thumbnail;
          } else {
            setStatus('error');
            setError('缺少图像来源 URL，无法编译');
            return;
          }
        } else if (srcUrl && isDomOnlyImageUrl(srcUrl)) {
          setStatus('fetching');
          dataUrl = await ensureRasterDataUrl(srcUrl, jobId);
          if (jobIdRef.current !== jobId) return;
        }
      }

      const runCompile = (source: { dataUrl?: string; imageToken?: string; srcUrl?: string }) => {
        setStatus('compiling');
        const startedAt = Date.now();
        if (elapsedTimer.current) clearInterval(elapsedTimer.current);
        elapsedTimer.current = window.setInterval(() => {
          setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
        }, 1000);
        const { promise, cancel } = compileViaPort(
          source,
          record.physics,
          (p) => {
            if (jobIdRef.current === jobId) scheduleProgress(jobId, p);
          },
          {
            force,
            onCached: () => {
              if (jobIdRef.current === jobId) notify('⚡ 命中本地编译缓存，结果瞬时呈现');
            },
          },
        );
        cancelCompileRef.current = cancel;
        return promise;
      };

      let result;
      try {
        result = await runCompile(
          dataUrl
            ? { dataUrl }
            : {
                imageToken: imageToken ?? undefined,
                srcUrl: srcUrl || undefined,
              },
        );
      } catch (firstErr) {
        if (
          firstErr instanceof Error &&
          firstErr.message === 'NEEDS_DOM_RASTERIZE' &&
          srcUrl &&
          jobIdRef.current === jobId
        ) {
          stopTimersAndStream();
          setStatus('fetching');
          const raster = await ensureRasterDataUrl(srcUrl, jobId);
          if (jobIdRef.current !== jobId) return;
          result = await runCompile({ dataUrl: raster });
        } else {
          throw firstErr;
        }
      }
      if (jobIdRef.current !== jobId) return;

      stopTimersAndStream();
      const rec: HistoryRecord = { ...record, result };
      setRecord(rec);
      await addRecord(rec);
      if (jobIdRef.current !== jobId) return;
      setStatus('ready');
    } catch (e) {
      if (jobIdRef.current !== jobId) return;
      stopTimersAndStream();
      setStatus('error');
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [ensureRasterDataUrl, notify, record, scheduleProgress, stopTimersAndStream]);

  const cancelCompile = useCallback(() => {
    jobIdRef.current += 1;
    stopTimersAndStream();
    setStatus(record ? 'confirm' : 'idle');
    notify('已取消生成，物理事实已保留');
  }, [notify, record, stopTimersAndStream]);

  const extractCharacterSheet = useCallback(
    async (mode: 'standard' | 'anime2real' = 'standard') => {
      if (!record) return;
      if (!isImageGenConfigured(settings)) {
        notify('请先在设置中配置可选生图模型');
        setSettingsOpen(true);
        return;
      }
      const isAnimeToReal = mode === 'anime2real';
      const prompt = isAnimeToReal
        ? ANIME_TO_REAL_CHARACTER_SHEET_PROMPT
        : CHARACTER_SHEET_EXTRACT_PROMPT;
      const assetPrefix = isAnimeToReal ? '漫转真人' : '50/50 角色';

      const jobId = jobIdRef.current;
      setExtractingMode(mode);
      setExtractError('');
      try {
        let refDataUrl = dataUrlRef.current;
        if (!refDataUrl && !imageTokenRef.current && !record.srcUrl && record.thumbnail) {
          refDataUrl = record.thumbnail;
        }
        if (!refDataUrl && record.srcUrl && isDomOnlyImageUrl(record.srcUrl)) {
          refDataUrl = await ensureRasterDataUrl(record.srcUrl, jobId);
          if (jobIdRef.current !== jobId) return;
        }
        let dataUrl: string;
        try {
          dataUrl = await generateImageViaBackground({
            prompt,
            referenceDataUrl: refDataUrl ?? undefined,
            referenceImageToken: refDataUrl ? undefined : (imageTokenRef.current ?? undefined),
            referenceSrcUrl: refDataUrl ? undefined : (record.srcUrl || undefined),
          });
        } catch (firstErr) {
          if (
            firstErr instanceof Error &&
            firstErr.message === 'NEEDS_DOM_RASTERIZE' &&
            record.srcUrl
          ) {
            const raster = await ensureRasterDataUrl(record.srcUrl, jobId);
            if (jobIdRef.current !== jobId) return;
            dataUrl = await generateImageViaBackground({
              prompt,
              referenceDataUrl: raster,
            });
          } else {
            throw firstErr;
          }
        }
        if (jobIdRef.current !== jobId) return;
        const asset: CharacterAsset = {
          id: uuid(),
          createdAt: Date.now(),
          name: `${assetPrefix} ${new Date().toLocaleTimeString()}`,
          dataUrl,
          prompt,
          sourceUrl: record.srcUrl,
        };
        await addAsset(asset);
        if (jobIdRef.current !== jobId) return;
        if (assetsLoadedRef.current) {
          setAssets((prev) => [asset, ...prev.filter((a) => a.id !== asset.id)]);
        } else {
          assetsPromiseRef.current = null;
          void ensureAssetsLoaded();
        }
        setExtractedAsset(asset);
        notify(isAnimeToReal ? '✓ 已生成真人资产图并存入资产库' : '✓ 已提取人物资产图并存入资产库');
      } catch (e) {
        if (jobIdRef.current !== jobId) return;
        const msg = e instanceof Error ? e.message : String(e);
        setExtractError(msg);
        notify(`✗ ${msg}`);
      } finally {
        setExtractingMode(null);
      }
    },
    [ensureAssetsLoaded, ensureRasterDataUrl, notify, record, settings],
  );

  useEffect(() => {
    if (visible && status === 'ready' && record?.result && isImageGenConfigured(settings) && !assetsLoadedRef.current) {
      void ensureAssetsLoaded();
    }
  }, [visible, status, record?.result, settings, ensureAssetsLoaded]);

  useEffect(() => {
    if (onRegisterOpen) {
      onRegisterOpen((detail) => {
        void openHud(detail);
      });
      return () => onRegisterOpen(null);
    }
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<OpenHudDetail>).detail ?? {};
      void openHud(detail);
    };
    window.addEventListener('vrc:open', onOpen);
    return () => window.removeEventListener('vrc:open', onOpen);
  }, [onRegisterOpen, openHud]);

  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (settingsOpen) {
        setSettingsOpen(false);
      } else if (historyOpen) {
        setHistoryOpen(false);
      } else {
        jobIdRef.current += 1;
        stopTimersAndStream();
        setVisible(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [visible, settingsOpen, historyOpen, stopTimersAndStream]);

  useEffect(() => {
    if (!visible) return;
    const onResize = () => setPos((p) => clampPos(p.x, p.y));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [visible, clampPos]);

  /**
   * Stable identity (memo gate for <HudWorkspace>): only the source URL or the
   * rasterizer dependency may change it.
   */
  const resolveSourceDataUrlForWorkspace = useCallback(
    () =>
      record?.srcUrl
        ? ensureRasterDataUrl(record.srcUrl, jobIdRef.current)
        : Promise.resolve(undefined),
    [ensureRasterDataUrl, record?.srcUrl],
  );

  const onHeaderDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement | null)?.closest('button')) return;
    dragCleanupRef.current?.();
    const start = { mx: e.clientX, my: e.clientY, x: pos.x, y: pos.y };
    const move = (ev: PointerEvent) =>
      setPos(clampPos(start.x + ev.clientX - start.mx, start.y + ev.clientY - start.my));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      dragCleanupRef.current = null;
    };
    dragCleanupRef.current = up;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  if (!visible) return null;

  const busy = status === 'fetching' || status === 'physics' || status === 'compiling';
  const imageGenEnabled = isImageGenConfigured(settings);
  const compileLabel =
    progress.phase === 'thinking'
      ? 'THINKING · 深度思考中…'
      : progress.phase === 'streaming'
        ? `COMPILING · 单步双输出流式中 (${progress.chars} chars)`
        : 'CONNECTING · 正在连接 Vision LLM…';
  const statusLabel =
    status === 'fetching'
      ? 'FETCHING · CORS 代理抓图…'
      : status === 'physics'
        ? 'PHYSICS · 0-token 本地分析…'
        : status === 'compiling'
          ? compileLabel
          : '';

  const hudWidth = Math.min(HUD_WIDTH, window.innerWidth - 16);

  return (
    <div
      className="fixed z-[2147483647] text-paper"
      style={{ left: pos.x, top: pos.y, width: hudWidth }}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragOver(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const file = e.dataTransfer?.files?.[0];
        if (file) analyzeLocalFile(file);
      }}
    >
      <div
        className={`flex max-h-[640px] min-h-[120px] flex-col border bg-obsidian shadow-hud ${
          dragOver ? 'border-paper' : 'border-line'
        }`}
        style={{ maxHeight: Math.min(HUD_HEIGHT, window.innerHeight - 24) }}
      >
        {/* Draggable brutalist header */}
        <header
          onPointerDown={onHeaderDown}
          className="flex cursor-move select-none items-center gap-2 border-b border-ink bg-panel px-2.5 py-1.5"
        >
          <span className="text-2xs font-bold tracking-widest text-paper">
            传彩笔 CAIBI
          </span>
          <span
            className={`h-2 w-2 ${
              status === 'ready'
                ? 'bg-[#22C55E]'
                : status === 'error'
                  ? 'bg-[#EF4444]'
                  : status === 'confirm' || status === 'idle'
                    ? 'bg-paper'
                    : 'bg-[#EAB308]'
            }`}
          />
          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setHistoryOpen(!historyOpen);
                setSettingsOpen(false);
              }}
              className="border border-ink px-1.5 py-0.5 text-2xs text-mute hover:border-paper hover:text-paper"
              title="历史记录"
            >
              历史
            </button>
            <button
              type="button"
              onClick={() => {
                setSettingsOpen(!settingsOpen);
                setHistoryOpen(false);
              }}
              className="border border-ink px-1.5 py-0.5 text-2xs text-mute hover:border-paper hover:text-paper"
              title="设置"
            >
              设置
            </button>
            <button
              type="button"
              onClick={() => {
                jobIdRef.current += 1;
                stopTimersAndStream();
                setVisible(false);
              }}
              className="border border-ink px-1.5 py-0.5 text-2xs text-mute hover:border-paper hover:text-paper"
              title="关闭"
            >
              ✕
            </button>
          </div>
        </header>

        {record && <PhysicsBar physics={record.physics} onCopied={notify} />}

        {status === 'idle' && !record && (
          <div className="flex-1 space-y-3 p-4">
            <div className="border border-ink bg-panel p-3 text-[11px] leading-relaxed text-mute">
              <div className="mb-1 text-2xs font-bold tracking-widest text-paper">
                READY · 传彩笔 CAIBI 视觉逆向工作台
              </div>
              <p>悬停任意网页图片并按 Alt+右键 或 Alt+Q 即可触发 0-token 物理分析，也可以直接上传本地图片或输入图片 URL。</p>
              <div className="mt-2 border-t border-ink pt-1.5 text-2xs text-dim">
                {settings.apiKey.trim()
                  ? `视觉模型：OpenAI · ${settings.model || '未填写'}`
                  : '视觉模型：未配置 Key（仍可免费使用 0-token 本地物理分析）'}
              </div>
            </div>

            <div className="space-y-1.5">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={handleLocalFileChange}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-full border border-paper bg-paper px-3 py-1.5 text-2xs font-bold tracking-wider text-obsidian hover:bg-[#E4E4E7]"
              >
                上传本地图片分析
              </button>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleAnalyzeUrlInput();
                }}
                className="flex gap-1"
              >
                <input
                  type="url"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="https://..."
                  spellCheck={false}
                  className="min-w-0 flex-1 border border-ink bg-obsidian px-2 py-1 text-[11px] text-paper placeholder:text-dim focus:border-paper focus:outline-none"
                />
                <button
                  type="submit"
                  className="shrink-0 border border-ink bg-panel px-2.5 py-1 text-2xs font-bold tracking-wider text-paper hover:border-paper"
                >
                  分析
                </button>
              </form>
            </div>

            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => setHistoryOpen(true)}
                className="flex-1 border border-ink px-2 py-1.5 text-2xs font-bold tracking-wider text-paper hover:border-paper"
              >
                打开历史记录
              </button>
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="flex-1 border border-ink px-2 py-1.5 text-2xs font-bold tracking-wider text-paper hover:border-paper"
              >
                配置 BYOK 设置
              </button>
            </div>
          </div>
        )}

        {status === 'confirm' && record && (
          <div className="vrc-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
            <div className="flex items-center gap-2.5 border border-ink bg-panel p-2">
              <img
                src={record.thumbnail}
                alt=""
                className="h-16 w-16 shrink-0 border border-ink object-cover"
                draggable={false}
              />
              <div className="min-w-0 flex-1 space-y-0.5 text-2xs">
                <div className="font-bold tracking-wider text-paper">
                  0-TOKEN 物理事实已就绪 · 请选择下一步操作
                </div>
                <div className="truncate text-mute">
                  视觉模型：OpenAI · {settings.model || '未填写'}
                  {!settings.apiKey ? '（未填 Key）' : ''}
                </div>
                <div className="truncate text-dim">
                  生图模型：
                  {imageGenEnabled
                    ? `OpenAI · ${settings.imageGenModel}`
                    : '未启用（可在设置选配）'}
                </div>
              </div>
            </div>

            <div className="space-y-1.5">
              <button
                type="button"
                onClick={() => void startCompile()}
                className="w-full border border-paper bg-paper px-3 py-2 text-left text-2xs font-bold tracking-wider text-obsidian hover:bg-[#E4E4E7]"
              >
                开始 Vision LLM 解构（JSON + 精简版提示词）
              </button>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  disabled={extractingMode !== null}
                  onClick={() => void extractCharacterSheet('standard')}
                  className="flex-1 border border-ink bg-panel px-2 py-1.5 text-2xs font-bold tracking-wider text-paper hover:border-paper disabled:opacity-50"
                >
                  {extractingMode === 'standard'
                    ? '提取人物资产图中…'
                    : imageGenEnabled
                      ? '提取人物资产图（50/50）'
                      : '提取人物资产图（需配生图）'}
                </button>
                <button
                  type="button"
                  disabled={extractingMode !== null}
                  onClick={() => void extractCharacterSheet('anime2real')}
                  className="flex-1 border border-ink bg-panel px-2 py-1.5 text-2xs font-bold tracking-wider text-paper hover:border-paper disabled:opacity-50"
                >
                  {extractingMode === 'anime2real'
                    ? '漫转真人资产图中…'
                    : imageGenEnabled
                      ? '漫转真人资产图（50/50）'
                      : '漫转真人资产图（需配生图）'}
                </button>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  className="shrink-0 border border-ink px-2.5 py-1.5 text-2xs text-mute hover:border-paper hover:text-paper"
                >
                  切换模型
                </button>
              </div>
            </div>

            <ExtractedAssetPreview
              asset={extractedAsset}
              error={extractError}
              onNotify={notify}
            />
          </div>
        )}

        {busy && (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 p-6">
            <div className="flex h-2.5 w-44 border border-ink bg-panel p-0.5">
              <div className="h-full w-1/2 bg-paper" />
            </div>
            <div className="text-2xs font-bold tracking-widest text-paper">{statusLabel}</div>
            {status === 'compiling' && (
              <>
                <div className="text-center text-2xs text-dim">
                  已耗时 {elapsedSec}s · 首包上限 300s / 包间空闲上限 120s
                  {progress.phase === 'connecting' && progress.probe === 'ok' && (
                    <span className="text-[#10B981]"> · 链路连通正常</span>
                  )}
                  {progress.phase === 'connecting' && progress.probe === 'warn' && (
                    <span className="text-[#F59E0B]"> · 链路探测无响应（可取消重试）</span>
                  )}
                </div>
                {progress.phase === 'streaming' && progress.partial && (
                  <StreamingPreview partial={progress.partial} />
                )}
                <button
                  type="button"
                  onClick={cancelCompile}
                  className="mt-1 border border-ink px-3 py-1 text-2xs text-mute hover:border-paper hover:text-paper"
                >
                  ✕ 取消生成
                </button>
              </>
            )}
          </div>
        )}

        {status === 'error' && (
          <div className="flex-1 space-y-2 p-3">
            <div className="border border-[#EF4444] p-2">
              <div className="text-2xs font-bold tracking-widest text-[#EF4444]">
                ✗ {record ? 'LLM 编译失败（物理事实已保留）' : '发生错误'}
              </div>
              <p className="mt-1 break-words text-[11px] leading-relaxed text-mute">
                {error}
              </p>
            </div>
            <div className="flex flex-wrap gap-1">
              {record && !record.result && (
                <>
                  <button
                    type="button"
                    onClick={() => void startCompile()}
                    className="border border-paper bg-paper px-2 py-1 text-2xs font-bold tracking-widest text-obsidian hover:bg-[#E4E4E7]"
                  >
                    ↻ 重试编译
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setError('');
                      setStatus('confirm');
                    }}
                    className="border border-ink px-2 py-1 text-2xs text-mute hover:border-paper hover:text-paper"
                  >
                    ← 返回待确认
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="border border-ink px-2 py-1 text-2xs text-mute hover:border-paper hover:text-paper"
              >
                检查 BYOK 设置
              </button>
            </div>
          </div>
        )}

        {record?.result && status === 'ready' && (
          <HudWorkspace
            key={record.id}
            record={record}
            onCopied={notify}
            imageGenEnabled={imageGenEnabled}
            onRecompile={() => void startCompile(true)}
            sourceDataUrl={sourceDataUrl}
            sourceImageToken={sourceImageToken}
            sourceAvailable={Boolean(sourceDataUrl || sourceImageToken || record.srcUrl)}
            onResolveSourceDataUrl={
              record.srcUrl ? resolveSourceDataUrlForWorkspace : undefined
            }
            assets={assets}
            onSaveAsset={handleSaveAsset}
            onDeleteAsset={handleDeleteAsset}
            onGeneratedImage={handleGeneratedImage}
            onDeleteGeneratedImage={handleDeleteGeneratedImage}
            onExtractCharacter={() => void extractCharacterSheet('standard')}
            onExtractAnimeToReal={() => void extractCharacterSheet('anime2real')}
            extractingMode={extractingMode}
            extractedAsset={extractedAsset}
            extractError={extractError}
          />
        )}

        {historyOpen && (
          <HistoryDrawer
            assets={assets}
            assetsLoaded={assetsLoaded}
            onEnsureAssets={ensureAssetsLoaded}
            busy={status === 'compiling' || extractingMode !== null}
            onSaveAsset={handleSaveAsset}
            onDeleteAsset={handleDeleteAsset}
            onToggleStarAsset={handleToggleStarAsset}
            onRenameAsset={handleRenameAsset}
            onReorderAssets={handleReorderAssets}
            onRecordDeleted={(deletedId) => {
              if (record?.id === deletedId) {
                setRecord(null);
                setStatus('idle');
                setSourceState(null, null);
                setExtractedAsset(null);
                setExtractError('');
              }
            }}
            onCleared={() => {
              setRecord(null);
              setStatus('idle');
              setSourceState(null, null);
              setExtractedAsset(null);
              setExtractError('');
            }}
            onGeneratedDeleted={(recordId, updated) => {
              if (!updated) return;
              setRecord((prev) =>
                prev && prev.id === recordId
                  ? { ...prev, generatedImages: updated.generatedImages }
                  : prev,
              );
            }}
            onSelect={(r) => {
              jobIdRef.current += 1;
              stopTimersAndStream();
              const normalizedRecord: HistoryRecord = r.result
                ? { ...r, result: normalizeCompiledResult(r.result, r.physics) }
                : r;
              setRecord(normalizedRecord);
              setStatus(normalizedRecord.result ? 'ready' : 'error');
              setError(normalizedRecord.result ? '' : '该记录编译失败，无 LLM 结果');
              setExtractedAsset(null);
              setExtractError('');
              setExtractingMode(null);
              setSourceState(r.srcUrl ? null : (r.thumbnail || null), null);
              setHistoryOpen(false);
            }}
            onClose={() => setHistoryOpen(false)}
            onNotify={notify}
          />
        )}

        {settingsOpen && (
          <SettingsModal
            settings={settings}
            onClose={() => setSettingsOpen(false)}
            onSaved={setSettings}
            onNotify={notify}
          />
        )}

        {toast && (
          <div className="pointer-events-none absolute bottom-3 left-1/2 z-50 -translate-x-1/2 border border-paper bg-obsidian px-3 py-1 text-2xs font-bold tracking-wider text-paper shadow-hud">
            {toast}
          </div>
        )}
      </div>
    </div>
  );
}

const STREAM_FIELD_LABELS: Record<string, string> = {
  subject: '主体',
  style_medium: '风格媒介',
  composition_camera: '构图镜头',
  lighting_atmosphere: '光效氛围',
  color_palette: '色彩',
  details_texture: '细节材质',
};

/**
 * Progressive streaming preview: renders JSON fields as they close and the
 * short_prompt fragment as it grows. Memoized so only the ~100ms-throttled
 * snapshot pushes (never per-token chunks) reach the DOM.
 */
const StreamingPreview = memo(function StreamingPreview({
  partial,
}: {
  partial: PartialCompileSnapshot;
}) {
  const jp = partial.json_prompt ?? {};
  const jpKeys = Object.keys(jp);
  const tags = partial.tags ?? [];
  if (!partial.category && tags.length === 0 && jpKeys.length === 0 && !partial.short_prompt) {
    return null;
  }
  return (
    <div className="vrc-scroll max-h-44 w-full space-y-1 overflow-y-auto border border-ink bg-panel p-2 text-left">
      <div className="text-2xs font-bold tracking-widest text-[#10B981]">
        STREAM · 字段渐进解锁
      </div>
      {partial.category && (
        <div className="text-2xs text-paper">
          <span className="text-mute">category：</span>
          {partial.category}
        </div>
      )}
      {tags.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {tags.map((t, i) => (
            <span key={`${t}-${i}`} className="border border-ink px-1 text-2xs text-mute">
              {t}
            </span>
          ))}
        </div>
      )}
      {jpKeys.map((k) => (
        <div key={k} className="text-2xs leading-relaxed text-mute">
          <span className="text-paper">{STREAM_FIELD_LABELS[k] ?? k}：</span>
          {jp[k]}
        </div>
      ))}
      {partial.short_prompt && (
        <div className="border-t border-ink pt-1 text-2xs leading-relaxed text-paper">
          <span className="text-mute">short_prompt：</span>
          {partial.short_prompt}
          <span className="text-[#10B981]">▌</span>
        </div>
      )}
    </div>
  );
});
