import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CharacterAsset, HistoryRecord } from '../utils/types';
import {
  COLOR_FAMILIES,
  clearRecords,
  deleteGeneratedImage,
  deleteRecord,
  exportAllMarkdown,
  listGeneratedPage,
  listRecordsPage,
  type GeneratedPageItem,
} from '../services/db';
import { BlobImage, ConfirmDeleteButton, resolveAndDownloadImage } from './ui';

const RECORDS_PAGE_SIZE = 25;
const GENERATED_PAGE_SIZE = 30;
/** Rows rendered beyond the visible window on both sides of the virtual list. */
const VIRTUAL_OVERSCAN = 5;
/** Conservative row-height estimates per tab; calibrated against the first real row. */
const ROW_ESTIMATES: Record<'records' | 'generated' | 'assets', number> = {
  records: 66,
  generated: 76,
  assets: 98,
};

/**
 * Lightweight fixed-row virtual window for the history drawer's three tabs.
 * Only the visible slice (plus overscan) stays mounted; the row height is
 * measured from the first real row and corrected once, so estimates never
 * drift far enough to misalign click targets.
 */
function useVirtualWindow(
  scrollRef: React.RefObject<HTMLDivElement | null>,
  itemCount: number,
  estimate: number,
) {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(560);
  const rowHRef = useRef(estimate);
  const [rowH, setRowH] = useState(estimate);
  const viewportRef = useRef(560);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
    if (el.clientHeight > 0 && Math.abs(el.clientHeight - viewportRef.current) > 2) {
      viewportRef.current = el.clientHeight;
      setViewportH(el.clientHeight);
    }
  }, [scrollRef]);

  const measureRow = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const h = el.getBoundingClientRect().height;
    if (h > 10 && Math.abs(h - rowHRef.current) > 0.5) {
      rowHRef.current = h;
      setRowH(h);
    }
  }, []);

  useEffect(() => {
    rowHRef.current = estimate;
    setRowH(estimate);
    setScrollTop(0);
  }, [estimate]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && el.clientHeight > 0 && Math.abs(el.clientHeight - viewportRef.current) > 2) {
      viewportRef.current = el.clientHeight;
      setViewportH(el.clientHeight);
    }
  }, [scrollRef, estimate]);

  const safeRowH = Math.max(24, rowH);
  const start = Math.max(0, Math.floor(scrollTop / safeRowH) - VIRTUAL_OVERSCAN);
  const end = Math.min(itemCount, Math.ceil((scrollTop + viewportH) / safeRowH) + VIRTUAL_OVERSCAN);
  return { start, end, rowH: safeRowH, onScroll, measureRow };
}

export function HistoryDrawer({
  assets,
  assetsLoaded = true,
  onEnsureAssets,
  busy = false,
  onSaveAsset,
  onDeleteAsset,
  onToggleStarAsset,
  onRenameAsset,
  onReorderAssets,
  onRecordDeleted,
  onCleared,
  onGeneratedDeleted,
  onSelect,
  onClose,
  onNotify,
}: {
  assets: CharacterAsset[];
  assetsLoaded?: boolean;
  onEnsureAssets?: () => Promise<unknown>;
  busy?: boolean;
  onSaveAsset?: (asset: { name: string; dataUrl: string; prompt: string }) => Promise<void>;
  onDeleteAsset: (id: string) => Promise<void>;
  onToggleStarAsset?: (id: string) => Promise<void>;
  onRenameAsset?: (id: string, name: string) => Promise<void>;
  onReorderAssets?: (orderedIds: string[]) => Promise<void>;
  onRecordDeleted?: (id: string) => void;
  onCleared?: () => void;
  onGeneratedDeleted?: (recordId: string, updated: HistoryRecord | null) => void;
  onSelect: (r: HistoryRecord) => void;
  onClose: () => void;
  onNotify: (msg: string) => void;
}) {
  const [tab, setTab] = useState<'records' | 'generated' | 'assets'>('records');
  const [records, setRecords] = useState<HistoryRecord[] | null>(null);
  const [totalRecords, setTotalRecords] = useState(0);
  const [filteredTotal, setFilteredTotal] = useState(0);
  const [generatedTotal, setGeneratedTotal] = useState(0);
  const [recordsHasMore, setRecordsHasMore] = useState(false);
  const [loadingMoreRecords, setLoadingMoreRecords] = useState(false);

  const [generatedItems, setGeneratedItems] = useState<GeneratedPageItem[] | null>(null);
  const [generatedHasMore, setGeneratedHasMore] = useState(false);
  const [loadingMoreGen, setLoadingMoreGen] = useState(false);

  const [keyword, setKeyword] = useState('');
  const [family, setFamily] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const clearTimerRef = useRef<number | null>(null);
  const assetFileRef = useRef<HTMLInputElement | null>(null);
  const querySeqRef = useRef(0);
  const [dragAssetId, setDragAssetId] = useState<string | null>(null);
  const [dragOverAssetId, setDragOverAssetId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const virtualItemCount =
    tab === 'records'
      ? (records?.length ?? 0)
      : tab === 'generated'
        ? (generatedItems?.length ?? 0)
        : assets.length;
  const virtual = useVirtualWindow(listScrollRef, virtualItemCount, ROW_ESTIMATES[tab]);

  useEffect(() => {
    const seq = ++querySeqRef.current;
    listRecordsPage({ offset: 0, limit: RECORDS_PAGE_SIZE, keyword, family }).then((res) => {
      if (querySeqRef.current !== seq) return;
      setRecords(res.items);
      setTotalRecords(res.total);
      setFilteredTotal(res.filteredTotal);
      setGeneratedTotal(res.generatedTotal);
      setRecordsHasMore(res.hasMore);
    });
  }, [keyword, family]);

  useEffect(() => {
    return () => {
      querySeqRef.current += 1;
      if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (tab === 'assets' && !assetsLoaded) {
      void onEnsureAssets?.();
    } else if (tab === 'generated' && generatedItems === null) {
      void listGeneratedPage({ offset: 0, limit: GENERATED_PAGE_SIZE }).then((res) => {
        setGeneratedItems(res.items);
        setGeneratedTotal(res.total);
        setGeneratedHasMore(res.hasMore);
      });
    }
  }, [tab, assetsLoaded, onEnsureAssets, generatedItems]);

  const loadMoreRecords = useCallback(() => {
    if (!recordsHasMore || loadingMoreRecords || !records) return;
    const seq = querySeqRef.current;
    setLoadingMoreRecords(true);
    void listRecordsPage({
      offset: records.length,
      limit: RECORDS_PAGE_SIZE,
      keyword,
      family,
    })
      .then((res) => {
        if (querySeqRef.current !== seq) return;
        setRecords((prev) => (prev ? [...prev, ...res.items] : res.items));
        setRecordsHasMore(res.hasMore);
      })
      .finally(() => {
        setLoadingMoreRecords(false);
      });
  }, [recordsHasMore, loadingMoreRecords, records, keyword, family]);

  const loadMoreGenerated = useCallback(() => {
    if (!generatedHasMore || loadingMoreGen || !generatedItems) return;
    setLoadingMoreGen(true);
    void listGeneratedPage({
      offset: generatedItems.length,
      limit: GENERATED_PAGE_SIZE,
    })
      .then((res) => {
        setGeneratedItems((prev) => (prev ? [...prev, ...res.items] : res.items));
        setGeneratedHasMore(res.hasMore);
      })
      .finally(() => {
        setLoadingMoreGen(false);
      });
  }, [generatedHasMore, loadingMoreGen, generatedItems]);

  const removeGenerated = async (recordId: string, imageId: string) => {
    const updated = await deleteGeneratedImage(recordId, imageId);
    setGeneratedItems((prev) => (prev ? prev.filter((item) => item.image.id !== imageId) : prev));
    if (updated) {
      setGeneratedTotal((n) => Math.max(0, n - 1));
      setRecords((prev) =>
        prev
          ? prev.map((r) =>
              r.id === recordId ? { ...r, generatedImages: updated.generatedImages } : r,
            )
          : prev,
      );
    }
    onGeneratedDeleted?.(recordId, updated);
    onNotify(updated ? '✓ 已删除该生成图片' : '✗ 删除失败（记录不存在）');
  };

  const handleSelect = (r: HistoryRecord) => {
    if (busy) {
      onNotify('✗ 当前正在解构或提取中，请稍候再切换记录');
      return;
    }
    onSelect(r);
  };

  const remove = async (id: string) => {
    const target = records?.find((r) => r.id === id);
    const removedGens = target?.generatedImages?.length ?? 0;
    await deleteRecord(id);
    setRecords((prev) => (prev ? prev.filter((r) => r.id !== id) : prev));
    setTotalRecords((n) => Math.max(0, n - 1));
    setFilteredTotal((n) => Math.max(0, n - 1));
    if (removedGens > 0) setGeneratedTotal((n) => Math.max(0, n - removedGens));
    setGeneratedItems((prev) => (prev ? prev.filter((item) => item.record.id !== id) : prev));
    onRecordDeleted?.(id);
    onNotify('✓ 已删除该记录');
  };

  const clearAll = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      if (clearTimerRef.current) clearTimeout(clearTimerRef.current);
      clearTimerRef.current = window.setTimeout(() => {
        setConfirmClear(false);
        clearTimerRef.current = null;
      }, 3000);
      return;
    }
    if (clearTimerRef.current) {
      clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
    setConfirmClear(false);
    await clearRecords();
    setRecords([]);
    setTotalRecords(0);
    setFilteredTotal(0);
    setGeneratedTotal(0);
    setRecordsHasMore(false);
    setGeneratedItems([]);
    setGeneratedHasMore(false);
    onCleared?.();
    onNotify('✓ 已清空历史记录');
  };

  const cancelClear = () => {
    if (clearTimerRef.current) {
      clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
    setConfirmClear(false);
  };

  const exportAll = async () => {
    if (totalRecords === 0) return;
    const md = await exportAllMarkdown();
    if (!md) return;
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `chuancaibi-history-${Date.now()}.md`;
    a.click();
    URL.revokeObjectURL(url);
    onNotify(`✓ 已导出 ${totalRecords} 条记录 (.md)`);
  };

  return (
    <div className="absolute inset-0 z-20 flex">
      <div className="flex-1 bg-obsidian/70" onClick={onClose} />
      <div className="flex h-full w-[340px] shrink-0 flex-col border-l border-ink bg-obsidian">
        <div className="flex items-center justify-between border-b border-ink px-3 py-2">
          <span className="text-2xs font-bold tracking-widest text-paper">
            HISTORY ·{' '}
            {tab === 'records'
              ? records
                ? filteredTotal
                : '…'
              : tab === 'generated'
                ? records
                  ? generatedTotal
                  : '…'
                : assetsLoaded
                  ? assets.length
                  : '…'}
          </span>
          <div className="flex items-center gap-1">
            {tab === 'records' && records && totalRecords > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => void exportAll()}
                  className="border border-ink px-1.5 py-0.5 text-2xs text-mute hover:border-paper hover:text-paper"
                  title="导出全部历史记录为 Markdown"
                >
                  导出全部
                </button>
                <button
                  type="button"
                  onClick={() => void clearAll()}
                  className={`border px-1.5 py-0.5 text-2xs ${
                    confirmClear
                      ? 'border-[#EF4444] bg-[#EF4444] font-bold text-paper'
                      : 'border-ink text-mute hover:border-[#EF4444] hover:text-[#EF4444]'
                  }`}
                  title={confirmClear ? '再次点击确认清空全部历史' : '清空全部历史'}
                >
                  {confirmClear ? '确认清空?' : 'CLEAR'}
                </button>
                {confirmClear && (
                  <button
                    type="button"
                    onClick={cancelClear}
                    className="border border-ink px-1.5 py-0.5 text-2xs text-mute hover:border-paper hover:text-paper"
                  >
                    取消
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              onClick={onClose}
              title="关闭"
              aria-label="关闭"
              className="border border-ink px-1.5 py-0.5 text-2xs text-mute hover:border-paper hover:text-paper"
            >
              ✕
            </button>
          </div>
        </div>

        <div className="flex border-b border-ink bg-panel">
          <button
            type="button"
            onClick={() => setTab('records')}
            className={`flex-1 border-r border-ink px-2 py-1.5 text-2xs font-bold tracking-wider ${
              tab === 'records' ? 'bg-paper text-obsidian' : 'text-mute hover:text-paper'
            }`}
          >
            解剖记录 ({records ? totalRecords : '…'})
          </button>
          <button
            type="button"
            onClick={() => {
              cancelClear();
              setTab('generated');
            }}
            className={`flex-1 border-r border-ink px-2 py-1.5 text-2xs font-bold tracking-wider ${
              tab === 'generated' ? 'bg-paper text-obsidian' : 'text-mute hover:text-paper'
            }`}
          >
            生成图片 ({records ? generatedTotal : '…'})
          </button>
          <button
            type="button"
            onClick={() => {
              cancelClear();
              setTab('assets');
            }}
            className={`flex-1 px-2 py-1.5 text-2xs font-bold tracking-wider ${
              tab === 'assets' ? 'bg-paper text-obsidian' : 'text-mute hover:text-paper'
            }`}
          >
            人物资产 ({assetsLoaded ? assets.length : '…'})
          </button>
        </div>

        {tab === 'records' ? (
          <>
            <div className="space-y-1.5 border-b border-ink p-2">
              <input
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="搜索关键词 / 标签 / 键名 / URL…"
                spellCheck={false}
                className="w-full border border-ink bg-obsidian px-2 py-1 text-[11px] text-paper placeholder:text-dim focus:border-paper focus:outline-none"
              />
              <div className="flex flex-wrap gap-1">
                <button
                  type="button"
                  onClick={() => setFamily('')}
                  className={`border px-1.5 py-0.5 text-2xs ${
                    family === '' ? 'border-paper bg-paper text-obsidian' : 'border-ink text-mute hover:border-paper'
                  }`}
                >
                  全部
                </button>
                {COLOR_FAMILIES.map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setFamily(f === family ? '' : f)}
                    className={`border px-1.5 py-0.5 text-2xs ${
                      family === f ? 'border-paper bg-paper text-obsidian' : 'border-ink text-mute hover:border-paper'
                    }`}
                  >
                    {f}
                  </button>
                ))}
              </div>
            </div>

            <div
              ref={listScrollRef}
              className="vrc-scroll min-h-0 flex-1 overflow-y-auto"
              onScroll={(e) => {
                virtual.onScroll();
                const el = e.currentTarget;
                if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
                  loadMoreRecords();
                }
              }}
            >
              {records === null && (
                <div className="p-3 text-2xs text-dim">读取 IndexedDB 中…</div>
              )}
              {records !== null && records.length === 0 && (
                <div className="p-3 text-2xs text-dim">无匹配的历史记录</div>
              )}
              {records !== null && records.length > 0 && (
                <div style={{ height: records.length * virtual.rowH, position: 'relative' }}>
                  {records.slice(virtual.start, virtual.end).map((r, i) => {
                    const idx = virtual.start + i;
                    return (
                      <div
                        key={r.id}
                        ref={idx === 0 ? virtual.measureRow : undefined}
                        onClick={() => handleSelect(r)}
                        style={{ position: 'absolute', top: idx * virtual.rowH, left: 0, right: 0 }}
                        className="group flex cursor-pointer items-center gap-2 border-b border-ink/60 px-2 py-2 hover:bg-panel"
                      >
                        <img
                          src={r.thumbnail}
                          alt=""
                          className="h-12 w-12 shrink-0 border border-ink object-cover"
                          draggable={false}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[11px] font-bold text-paper">
                            {r.result?.category ?? '未分类'}
                          </div>
                          <div className="truncate text-2xs text-dim">
                            {new Date(r.createdAt).toLocaleString()}
                          </div>
                          <div className="mt-0.5 flex gap-0.5">
                            {(r.physics?.palette ?? []).slice(0, 5).map((c, pi) => (
                              <span
                                key={pi}
                                className="h-2 w-4 border border-ink"
                                style={{ backgroundColor: c.hex }}
                                title={`${c.hex} ${c.percentage}%`}
                              />
                            ))}
                            <span className="ml-1 text-2xs text-dim">{r.physics?.aspectRatio}</span>
                            {(r.generatedImages?.length ?? 0) > 0 && (
                              <span className="ml-1 text-2xs text-mute">
                                · {r.generatedImages!.length} 图
                              </span>
                            )}
                          </div>
                        </div>
                        <ConfirmDeleteButton
                          onConfirm={() => remove(r.id)}
                          title="删除记录"
                          className="shrink-0 border border-ink px-1 py-0.5 text-2xs text-dim opacity-0 hover:border-paper hover:text-paper focus:opacity-100 group-hover:opacity-100"
                          confirmClassName="shrink-0"
                        />
                      </div>
                    );
                  })}
                </div>
              )}
              {recordsHasMore && (
                <div className="p-2 text-center">
                  <button
                    type="button"
                    disabled={loadingMoreRecords}
                    onClick={loadMoreRecords}
                    className="border border-ink px-3 py-1 text-2xs text-mute hover:border-paper hover:text-paper disabled:opacity-50"
                  >
                    {loadingMoreRecords ? '加载中…' : `加载更多 (${records?.length ?? 0}/${filteredTotal})`}
                  </button>
                </div>
              )}
            </div>
          </>
        ) : tab === 'generated' ? (
          <div
            ref={listScrollRef}
            className="vrc-scroll min-h-0 flex-1 overflow-y-auto"
            onScroll={(e) => {
              virtual.onScroll();
              const el = e.currentTarget;
              if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
                loadMoreGenerated();
              }
            }}
          >
            {generatedItems === null && (
              <div className="p-3 text-2xs text-dim">读取 IndexedDB 中…</div>
            )}
            {generatedItems !== null && generatedItems.length === 0 && (
              <div className="p-3 text-2xs text-dim">
                暂无生成图片。在解构结果页使用「按 JSON 提示词生图」或「按精简版提示词生图」后会自动保存在此。
              </div>
            )}
            {generatedItems !== null && generatedItems.length > 0 && (
              <div style={{ height: generatedItems.length * virtual.rowH, position: 'relative' }}>
                {generatedItems.slice(virtual.start, virtual.end).map(({ record: r, image }, i) => {
                  const idx = virtual.start + i;
                  return (
                    <div
                      key={image.id}
                      ref={idx === 0 ? virtual.measureRow : undefined}
                      onClick={() => handleSelect(r)}
                      style={{ position: 'absolute', top: idx * virtual.rowH, left: 0, right: 0 }}
                      className="group flex cursor-pointer items-start gap-2 border-b border-ink/60 px-2 py-2 hover:bg-panel"
                      title="点击打开所属解剖记录"
                    >
                      <BlobImage
                        dataUrl={image.dataUrl}
                        thumbnail={image.thumbnail}
                        blobId={image.blobId}
                        alt="Generated"
                        className="h-14 w-14 shrink-0 border border-ink bg-obsidian object-cover"
                        draggable={false}
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="truncate text-[11px] font-bold text-paper">
                          {r.result?.category ?? '未分类'} · {image.source === 'json' ? 'JSON' : '精简版'}
                        </div>
                        <div className="truncate text-2xs text-dim">
                          {new Date(image.createdAt).toLocaleString()}
                          {image.referenceSummary ? ` · ${image.referenceSummary}` : ''}
                        </div>
                        <div className="flex flex-wrap gap-1">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void resolveAndDownloadImage(
                                image.dataUrl,
                                image.blobId,
                                `vrc-gen-${image.createdAt}`,
                              ).then((ok) => {
                                onNotify(ok ? '✓ 已下载生成图片' : '✗ 读取图像失败');
                              });
                            }}
                            className="border border-ink px-1.5 py-0.5 text-2xs text-mute hover:border-paper hover:text-paper"
                          >
                            ↓ 下载图片
                          </button>
                        </div>
                      </div>
                      <ConfirmDeleteButton
                        onConfirm={() => removeGenerated(r.id, image.id)}
                        title="删除生成图片"
                        className="shrink-0 border border-ink px-1 py-0.5 text-2xs text-dim opacity-0 hover:border-paper hover:text-paper focus:opacity-100 group-hover:opacity-100"
                        confirmClassName="shrink-0"
                      />
                    </div>
                  );
                })}
              </div>
            )}
            {generatedHasMore && (
              <div className="p-2 text-center">
                <button
                  type="button"
                  disabled={loadingMoreGen}
                  onClick={loadMoreGenerated}
                  className="border border-ink px-3 py-1 text-2xs text-mute hover:border-paper hover:text-paper disabled:opacity-50"
                >
                  {loadingMoreGen ? '加载中…' : `加载更多 (${generatedItems?.length ?? 0}/${generatedTotal})`}
                </button>
              </div>
            )}
          </div>
        ) : (
          <div ref={listScrollRef} className="vrc-scroll min-h-0 flex-1 overflow-y-auto">
            {onSaveAsset && (
              <div className="flex items-center justify-between gap-2 border-b border-ink px-2 py-2">
                <input
                  ref={assetFileRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    const baseName = file.name.replace(/\.[^.]+$/, '').trim() || '自定义人物资产';
                    const reader = new FileReader();
                    reader.onload = () => {
                      const dataUrl = String(reader.result ?? '');
                      if (dataUrl) {
                        void onSaveAsset({
                          name: baseName,
                          dataUrl,
                          prompt: '用户上传人物资产',
                        });
                      }
                    };
                    reader.readAsDataURL(file);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  onClick={() => assetFileRef.current?.click()}
                  className="border border-paper bg-paper px-2 py-1 text-2xs font-bold tracking-wider text-obsidian hover:bg-[#E4E4E7]"
                >
                  + 上传人物资产
                </button>
                <span className="text-2xs text-dim">拖拽卡片可重排 · ★ 置顶</span>
              </div>
            )}
            {!assetsLoaded && (
              <div className="p-3 text-2xs text-dim">读取人物资产中…</div>
            )}
            {assetsLoaded && assets.length === 0 && (
              <div className="p-3 text-2xs text-dim">
                暂无保存的人物资产图。可点击上方「+ 上传人物资产」，或在解剖确认页/结果页提取。
              </div>
            )}
            {assetsLoaded && assets.length > 0 && (
              <div style={{ height: assets.length * virtual.rowH, position: 'relative' }}>
                {assets.slice(virtual.start, virtual.end).map((asset, i) => {
                  const idx = virtual.start + i;
                  const isDropTarget = dragOverAssetId === asset.id && dragAssetId !== asset.id;
                  return (
                    <div
                      key={asset.id}
                      ref={idx === 0 ? virtual.measureRow : undefined}
                      draggable={renamingId !== asset.id}
                      onDragStart={(e) => {
                        setDragAssetId(asset.id);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', asset.id);
                      }}
                      onDragOver={(e) => {
                        if (!dragAssetId) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'move';
                        if (dragOverAssetId !== asset.id) setDragOverAssetId(asset.id);
                      }}
                      onDragLeave={() => {
                        if (dragOverAssetId === asset.id) setDragOverAssetId(null);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        const srcId = dragAssetId || e.dataTransfer.getData('text/plain');
                        setDragAssetId(null);
                        setDragOverAssetId(null);
                        if (!srcId || srcId === asset.id || !onReorderAssets) return;
                        const ids = assets.map((a) => a.id);
                        const fromIdx = ids.indexOf(srcId);
                        const toIdx = ids.indexOf(asset.id);
                        if (fromIdx === -1 || toIdx === -1) return;
                        ids.splice(fromIdx, 1);
                        ids.splice(toIdx, 0, srcId);
                        void onReorderAssets(ids);
                      }}
                      onDragEnd={() => {
                        setDragAssetId(null);
                        setDragOverAssetId(null);
                      }}
                      style={{ position: 'absolute', top: idx * virtual.rowH, left: 0, right: 0 }}
                      className={`group flex items-start gap-2 border-b px-2 py-2 hover:bg-panel ${
                        isDropTarget ? 'border-t-2 border-t-paper border-b-ink/60 bg-panel/70' : 'border-ink/60'
                      } ${renamingId !== asset.id ? 'cursor-grab active:cursor-grabbing' : ''}`}
                    >
                      <BlobImage
                        dataUrl={asset.dataUrl}
                        thumbnail={asset.thumbnail}
                        blobId={asset.blobId}
                        alt={asset.name}
                        className="h-14 w-14 shrink-0 border border-ink bg-obsidian object-cover"
                        draggable={false}
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        {renamingId === asset.id ? (
                          <div className="flex items-center gap-1">
                            <input
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  const next = renameDraft.trim();
                                  if (next && onRenameAsset) void onRenameAsset(asset.id, next);
                                  setRenamingId(null);
                                } else if (e.key === 'Escape') {
                                  setRenamingId(null);
                                }
                              }}
                              autoFocus
                              className="min-w-0 flex-1 border border-paper bg-obsidian px-1.5 py-0.5 text-[11px] text-paper focus:outline-none"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                const next = renameDraft.trim();
                                if (next && onRenameAsset) void onRenameAsset(asset.id, next);
                                setRenamingId(null);
                              }}
                              className="border border-paper bg-paper px-1.5 py-0.5 text-2xs font-bold text-obsidian"
                            >
                              保存
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1">
                            <span className="truncate text-[11px] font-bold text-paper">{asset.name}</span>
                            {onRenameAsset && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setRenamingId(asset.id);
                                  setRenameDraft(asset.name);
                                }}
                                className="shrink-0 text-2xs text-dim opacity-0 hover:text-paper focus:opacity-100 group-hover:opacity-100"
                                title="重命名"
                              >
                                ✎
                              </button>
                            )}
                          </div>
                        )}
                        <div className="truncate text-2xs text-dim">
                          {new Date(asset.createdAt).toLocaleString()}
                        </div>
                        <div className="flex flex-wrap gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              void resolveAndDownloadImage(
                                asset.dataUrl,
                                asset.blobId,
                                `vrc-character-${asset.createdAt}`,
                              ).then((ok) => {
                                onNotify(ok ? '✓ 已下载人物资产图' : '✗ 读取图像失败');
                              });
                            }}
                            className="border border-ink px-1.5 py-0.5 text-2xs text-mute hover:border-paper hover:text-paper"
                          >
                            ↓ 下载 PNG
                          </button>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {onToggleStarAsset && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void onToggleStarAsset(asset.id);
                            }}
                            className={`border px-1 py-0.5 text-2xs ${
                              asset.starred
                                ? 'border-[#EAB308] text-[#EAB308]'
                                : 'border-ink text-dim opacity-0 hover:border-paper hover:text-paper focus:opacity-100 group-hover:opacity-100'
                            }`}
                            title={asset.starred ? '取消星标' : '加星并置顶'}
                          >
                            {asset.starred ? '★' : '☆'}
                          </button>
                        )}
                        <ConfirmDeleteButton
                          onConfirm={() => onDeleteAsset(asset.id)}
                          title="删除人物资产"
                          className="shrink-0 border border-ink px-1 py-0.5 text-2xs text-dim opacity-0 hover:border-paper hover:text-paper focus:opacity-100 group-hover:opacity-100"
                          confirmClassName="shrink-0"
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
