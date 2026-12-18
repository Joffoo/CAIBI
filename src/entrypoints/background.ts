import type {
  CharacterAsset,
  ExtensionSettings,
  GeneratedImage,
  HistoryRecord,
  PhysicsResult,
} from '../utils/types';
import { loadSettings } from '../services/settings';
import { callVisionApi, fetchAvailableModels } from '../services/visionCompiler';
import { callImageGenApi } from '../services/imageGenerator';
import { lookupCompileCache, storeCompileCache } from '../services/compileCache';
import {
  analyzeImageUrl,
  fetchImagePayload,
  resolveImageDataUrl,
} from '../services/swImagePipeline';
import {
  dbAddAsset,
  dbAddRecord,
  dbAppendGeneratedImage,
  dbClearRecords,
  dbDeleteAsset,
  dbDeleteGeneratedImage,
  dbDeleteRecord,
  dbExportAllMarkdown,
  dbGetAssetDataUrl,
  dbGetBlobDataUrl,
  dbListAssets,
  dbListGeneratedPage,
  dbListRecords,
  dbListRecordsPage,
  dbReorderAssets,
  dbUpdateAsset,
} from '../services/db';

/**
 * Module B/C support — background service worker.
 * 1) CORS-safe image fetching pipeline (page CORS is bypassed here).
 * 2) BYOK Vision LLM request relay (avoids content-script CORS entirely).
 * 3) Global extension-origin IndexedDB history store + context menu / action triggers.
 */
export default defineBackground(() => {
  chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: 'vrc-analyze',
        title: '传彩笔 CAIBI · 视觉逆向解剖',
        contexts: ['image'],
      });
    });
  });

  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== 'vrc-analyze' || !tab?.id) return;
    chrome.tabs.sendMessage(tab.id, {
      type: 'OPEN_HUD',
      srcUrl: info.srcUrl,
    }).catch(() => {
      /* content script not present (e.g. chrome:// page) */
    });
  });

  chrome.action.onClicked.addListener((tab) => {
    if (!tab?.id) return;
    chrome.tabs.sendMessage(tab.id, { type: 'OPEN_HUD' }).catch(() => {
      /* ignore */
    });
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'ANALYZE_IMAGE_URL') {
      analyzeImageUrl(String(msg.url ?? ''))
        .then((payload) => sendResponse({ ok: true, ...payload }))
        .catch((e: unknown) =>
          sendResponse({ ok: false, error: errorMessage(e) }),
        );
      return true;
    }

    if (msg?.type === 'FETCH_IMAGE_BASE64') {
      fetchImagePayload(String(msg.url))
        .then((payload) => sendResponse({ ok: true, ...payload }))
        .catch((e: unknown) =>
          sendResponse({ ok: false, error: errorMessage(e) }),
        );
      return true; // async response
    }

    if (msg?.type === 'FETCH_MODELS') {
      fetchAvailableModels(msg.settings as ExtensionSettings)
        .then((models) => sendResponse({ ok: true, models }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'IMAGE_GENERATE') {
      (async () => {
        const settings = await loadSettings();
        let referenceDataUrl: string | undefined;
        if (typeof msg.referenceAssetId === 'string' && msg.referenceAssetId) {
          referenceDataUrl = (await dbGetAssetDataUrl(msg.referenceAssetId)) ?? undefined;
          if (!referenceDataUrl) throw new Error('未找到所选人物资产图像');
        } else {
          const hasRef =
            (typeof msg.referenceDataUrl === 'string' && msg.referenceDataUrl.length > 0) ||
            (typeof msg.referenceImageToken === 'string' && msg.referenceImageToken.length > 0) ||
            (typeof msg.referenceSrcUrl === 'string' && msg.referenceSrcUrl.length > 0);
          referenceDataUrl = hasRef
            ? await resolveImageDataUrl({
                dataUrl:
                  typeof msg.referenceDataUrl === 'string' ? msg.referenceDataUrl : undefined,
                imageToken:
                  typeof msg.referenceImageToken === 'string' ? msg.referenceImageToken : undefined,
                srcUrl:
                  typeof msg.referenceSrcUrl === 'string' ? msg.referenceSrcUrl : undefined,
              })
            : undefined;
        }
        const dataUrl = await callImageGenApi(
          {
            prompt: String(msg.prompt ?? ''),
            referenceDataUrl,
          },
          settings,
        );
        return { ok: true, dataUrl };
      })()
        .then(sendResponse)
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'DB_ADD') {
      dbAddRecord(msg.record as HistoryRecord)
        .then(() => sendResponse({ ok: true }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'DB_LIST') {
      dbListRecords(typeof msg.limit === 'number' ? msg.limit : 300)
        .then((records) => sendResponse({ ok: true, records }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'DB_PAGE') {
      dbListRecordsPage({
        offset: typeof msg.offset === 'number' ? msg.offset : 0,
        limit: typeof msg.limit === 'number' ? msg.limit : 25,
        keyword: typeof msg.keyword === 'string' ? msg.keyword : '',
        family: typeof msg.family === 'string' ? msg.family : '',
      })
        .then((page) => sendResponse({ ok: true, page }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'DB_GENERATED_PAGE') {
      dbListGeneratedPage({
        offset: typeof msg.offset === 'number' ? msg.offset : 0,
        limit: typeof msg.limit === 'number' ? msg.limit : 30,
      })
        .then((page) => sendResponse({ ok: true, page }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'DB_GET_BLOB') {
      dbGetBlobDataUrl(String(msg.blobId ?? ''))
        .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'DB_EXPORT_ALL') {
      dbExportAllMarkdown()
        .then((markdown) => sendResponse({ ok: true, markdown }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'DB_DELETE') {
      dbDeleteRecord(String(msg.id ?? ''))
        .then(() => sendResponse({ ok: true }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'DB_CLEAR') {
      dbClearRecords()
        .then(() => sendResponse({ ok: true }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'DB_APPEND_GEN') {
      dbAppendGeneratedImage(String(msg.recordId ?? ''), msg.image as GeneratedImage)
        .then((record) => sendResponse({ ok: true, record }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'DB_DELETE_GEN') {
      dbDeleteGeneratedImage(String(msg.recordId ?? ''), String(msg.imageId ?? ''))
        .then((record) => sendResponse({ ok: true, record }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'ASSET_ADD') {
      dbAddAsset(msg.asset as CharacterAsset)
        .then(() => sendResponse({ ok: true }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'ASSET_LIST') {
      dbListAssets(typeof msg.limit === 'number' ? msg.limit : 100)
        .then((assets) => sendResponse({ ok: true, assets }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'ASSET_DELETE') {
      dbDeleteAsset(String(msg.id ?? ''))
        .then(() => sendResponse({ ok: true }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'ASSET_UPDATE') {
      dbUpdateAsset(
        String(msg.id ?? ''),
        (msg.patch && typeof msg.patch === 'object' ? msg.patch : {}) as Partial<
          Pick<CharacterAsset, 'name' | 'starred' | 'sortOrder'>
        >,
      )
        .then(() => sendResponse({ ok: true }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    if (msg?.type === 'ASSET_REORDER') {
      const ids = Array.isArray(msg.orderedIds) ? msg.orderedIds.map(String) : [];
      dbReorderAssets(ids)
        .then(() => sendResponse({ ok: true }))
        .catch((e: unknown) => sendResponse({ ok: false, error: errorMessage(e) }));
      return true;
    }

    return false;
  });

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'vrc-compile') return;
    let ctrl: AbortController | null = null;
    let keepalive: ReturnType<typeof setInterval> | null = null;
    let disconnected = false;
    const stopKeepalive = () => {
      if (keepalive !== null) {
        clearInterval(keepalive);
        keepalive = null;
      }
    };
    const safePost = (payload: Record<string, unknown>) => {
      if (disconnected) return;
      try {
        port.postMessage(payload);
      } catch {
        disconnected = true;
        stopKeepalive();
      }
    };

    port.onDisconnect.addListener(() => {
      disconnected = true;
      stopKeepalive();
      ctrl?.abort();
    });

    port.onMessage.addListener(
      (msg: {
        type?: string;
        dataUrl?: string;
        imageToken?: string;
        srcUrl?: string;
        physics?: PhysicsResult;
        force?: boolean;
      }) => {
        if (msg?.type === 'CANCEL') {
          stopKeepalive();
          ctrl?.abort();
          return;
        }
        if (
          msg?.type === 'VISION_COMPILE_START' &&
          (msg.dataUrl || msg.imageToken || msg.srcUrl) &&
          msg.physics
        ) {
          ctrl?.abort();
          stopKeepalive();
          const current = new AbortController();
          ctrl = current;
          keepalive = setInterval(() => {
            safePost({ type: 'ping' });
          }, 15_000);
          (async () => {
            const settings = await loadSettings();
            if (!settings.apiKey.trim()) {
              throw new Error('未配置 API Key — 请打开 Settings 填写 BYOK 密钥');
            }
            if (!settings.model.trim()) {
              throw new Error('未配置视觉模型 — 请打开 Settings 填写或拉取视觉模型名');
            }
            const resolvedDataUrl = await resolveImageDataUrl({
              dataUrl: msg.dataUrl,
              imageToken: msg.imageToken,
              srcUrl: msg.srcUrl,
            });
            const model = settings.model.trim();
            // Content-hash compile cache (Ticket 09): serve identical bytes +
            // model + prompt-spec instantly without any external LLM request.
            if (!msg.force) {
              const cached = await lookupCompileCache(resolvedDataUrl, model);
              if (cached) {
                safePost({ type: 'done', data: cached, cached: true });
                return;
              }
            }
            const data = await callVisionApi(
              resolvedDataUrl,
              msg.physics as PhysicsResult,
              settings,
              {
                signal: current.signal,
                onProgress: (p) => safePost({ type: 'progress', ...p }),
              },
            );
            await storeCompileCache(resolvedDataUrl, model, data);
            safePost({ type: 'done', data });
          })()
            .catch((e: unknown) => {
              if (!current.signal.aborted && !disconnected) {
                safePost({ type: 'error', error: errorMessage(e) });
              }
            })
            .finally(() => {
              if (ctrl === current) stopKeepalive();
            });
        }
      },
    );
  });
});

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
