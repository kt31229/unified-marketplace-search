import { useCallback, useEffect, useId, useState } from 'react';
import type {
  ReferenceTarget,
  VisionSidecarStatus,
  VisualTargetsResponse,
} from '../../shared/index.ts';
import type { FetchLike } from './SettingsView.tsx';
import { formatVisionSidecarStatusLabel, getVisionSidecarBadgeClass } from './vision-status.ts';

export interface VisualMatchingViewProps {
  fetchImpl: FetchLike;
  onActiveReferenceTargetIdsChange?: (ids: string[] | null) => void;
}

export function VisualMatchingView({
  fetchImpl,
  onActiveReferenceTargetIdsChange,
}: VisualMatchingViewProps) {
  const [data, setData] = useState<VisualTargetsResponse | null>(null);
  const [sidecarStatus, setSidecarStatus] = useState<VisionSidecarStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [rescanning, setRescanning] = useState(false);
  const [savingSelection, setSavingSelection] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [indexedImagePaths, setIndexedImagePaths] = useState<Set<string>>(() => new Set());
  const checkboxIdPrefix = useId();

  const loadTargets = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const [targetsRes, statusRes] = await Promise.all([
        fetchImpl('/api/visual/targets'),
        fetchImpl('/api/visual/status').catch(() => null),
      ]);
      if (!targetsRes.ok) {
        throw new Error(`Failed to load Reference Targets (${targetsRes.status})`);
      }
      const json = (await targetsRes.json()) as VisualTargetsResponse;
      setData(json);
      if (statusRes?.ok) {
        const statusJson = (await statusRes.json()) as VisionSidecarStatus;
        setSidecarStatus(statusJson);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to load Reference Targets.');
    } finally {
      setLoading(false);
    }
  }, [fetchImpl]);

  useEffect(() => {
    void loadTargets();
  }, [loadTargets]);

  const handleRescan = async () => {
    setRescanning(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await fetchImpl('/api/visual/rescan', { method: 'POST' });
      if (!res.ok) {
        throw new Error(`Failed to rescan folder (${res.status})`);
      }
      const json = (await res.json()) as VisualTargetsResponse;
      const indexedByPath = new Map<string, { masked: boolean; isSwatch: boolean }>();
      for (const target of json.indexResult?.targets ?? []) {
        for (const img of target.images) {
          indexedByPath.set(img.relativePath, { masked: img.masked, isSwatch: img.isSwatch });
        }
      }
      const mergedTargets =
        indexedByPath.size > 0
          ? json.targets.map((target) => {
              const images = target.images.map((img) => {
                const indexed = indexedByPath.get(img.relativePath);
                return indexed
                  ? { ...img, masked: indexed.masked, isSwatch: indexed.isSwatch }
                  : img;
              });
              return {
                ...target,
                swatchCount: images.filter((img) => img.isSwatch).length,
                images,
              };
            })
          : json.targets;
      setIndexedImagePaths(new Set(indexedByPath.keys()));
      setData({ ...json, targets: mergedTargets });
      if (json.sidecarStatus) {
        setSidecarStatus(json.sidecarStatus);
      }
      const targetLabel = `${json.targets.length} Reference Target${json.targets.length === 1 ? '' : 's'}`;
      if (json.indexResult) {
        setStatusMessage(
          `Scanned ${targetLabel} (indexed ${json.indexResult.indexedCount}, skipped ${json.indexResult.skippedCount}).`,
        );
      } else {
        setStatusMessage(`Scanned ${targetLabel}.`);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to rescan folder.');
    } finally {
      setRescanning(false);
    }
  };

  const isTargetActive = (target: ReferenceTarget): boolean => {
    if (!data || data.activeReferenceTargetIds === null) {
      return true;
    }
    return data.activeReferenceTargetIds.includes(target.id);
  };

  const handleToggleTarget = async (target: ReferenceTarget) => {
    if (!data) {
      return;
    }
    const allIds = data.targets.map((t) => t.id);
    const currentActive =
      data.activeReferenceTargetIds === null ? allIds : data.activeReferenceTargetIds;
    const currentlyChecked = currentActive.includes(target.id);

    const nextActive = currentlyChecked
      ? currentActive.filter((id) => id !== target.id)
      : [...currentActive, target.id];

    const previous = data.activeReferenceTargetIds;
    setData({ ...data, activeReferenceTargetIds: nextActive });
    onActiveReferenceTargetIdsChange?.(nextActive);
    setSavingSelection(true);
    setErrorMessage(null);

    try {
      const res = await fetchImpl('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: {
            activeReferenceTargetIds: nextActive,
          },
        }),
      });
      if (!res.ok) {
        throw new Error(`Failed to save active Reference Targets (${res.status})`);
      }
    } catch (err) {
      setData((prev) => (prev ? { ...prev, activeReferenceTargetIds: previous } : prev));
      onActiveReferenceTargetIdsChange?.(previous);
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to save active Reference Targets.',
      );
    } finally {
      setSavingSelection(false);
    }
  };

  const activeCount = data ? data.targets.filter((target) => isTargetActive(target)).length : 0;

  return (
    <div className="flex flex-col gap-4">
      <header className="panel-box flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="m-0 text-lg font-bold text-slate-900">Visual Matching</h1>
          <p className="m-0 mt-0.5 text-xs text-slate-600">
            Folder:{' '}
            <code className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-800">
              {data?.resolvedReferenceImagesDir ?? 'Loading…'}
            </code>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {sidecarStatus && (
            <span
              data-testid="visual-sidecar-badge"
              className={`rounded-full border px-2.5 py-1 text-xs font-medium ${getVisionSidecarBadgeClass(
                sidecarStatus.status,
              )}`}
            >
              Sidecar: {formatVisionSidecarStatusLabel(sidecarStatus)}
            </span>
          )}
          {data && (
            <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 tabular">
              {activeCount} of {data.targets.length} active
            </span>
          )}
          <button
            type="button"
            disabled={rescanning || loading}
            onClick={() => void handleRescan()}
            className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
          >
            {rescanning ? 'Rescanning…' : 'Rescan folder'}
          </button>
        </div>
      </header>

      <section
        aria-label="Reference Image filename conventions"
        className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600"
      >
        <p className="m-0 font-semibold text-slate-800">Reference Image filename keywords</p>
        <ul className="m-0 mt-1 list-disc space-y-0.5 pl-4">
          <li>
            <code className="rounded bg-amber-100 px-1 py-0.25 text-amber-900">swatch</code> —
            Filenames containing <code>swatch</code> (case-insensitive) are labeled and processed as
            swatches, skipping foreground auto-masking and cropping so the full frame is matched.
          </li>
          <li>
            <code className="rounded bg-violet-100 px-1 py-0.25 text-violet-900">texture</code> —
            Filenames containing <code>texture</code> (case-insensitive, including{' '}
            <code>textures</code>) are labeled and processed as textures, skipping Stage 2 local
            feature reranking for repeating or geometric prints (such as stripes or plaid).
          </li>
        </ul>
      </section>

      <div role="status" aria-live="polite" className="empty:hidden">
        {statusMessage && (
          <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
            {statusMessage}
          </div>
        )}
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
        >
          {errorMessage}
        </div>
      )}

      {loading && !data ? (
        <div className="panel-box text-sm text-slate-500">Loading Reference Targets…</div>
      ) : data && !data.exists ? (
        <div className="panel-box flex flex-col gap-2 text-sm text-slate-700">
          <p className="m-0 font-medium text-slate-900">Reference images directory not found</p>
          <p className="m-0 text-xs text-slate-600">
            Create <code>{data.resolvedReferenceImagesDir}</code> and add subfolders (one per
            Reference Target) or loose image files, or configure a different folder in Settings.
          </p>
        </div>
      ) : data && data.targets.length === 0 ? (
        <div className="panel-box flex flex-col gap-2 text-sm text-slate-700">
          <p className="m-0 font-medium text-slate-900">No Reference Targets found</p>
          <p className="m-0 text-xs text-slate-600">
            Add subfolders of garment photos / fabric swatches (or loose <code>.png</code>,{' '}
            <code>.jpg</code>, <code>.webp</code>, <code>.bmp</code> files) inside{' '}
            <code>{data.resolvedReferenceImagesDir}</code>, then click Rescan folder.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-4">
          {data?.targets.map((target) => {
            const checked = isTargetActive(target);
            const checkboxId = `${checkboxIdPrefix}-${target.id}`;
            return (
              <article
                key={target.id}
                data-testid={`reference-target-${target.id}`}
                className={`panel-box flex flex-col gap-3 transition-colors ${
                  checked ? 'border-blue-300' : 'opacity-75'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <input
                      id={checkboxId}
                      type="checkbox"
                      checked={checked}
                      disabled={savingSelection}
                      onChange={() => void handleToggleTarget(target)}
                      className="h-4 w-4 rounded border-slate-300 text-blue-600 cursor-pointer"
                    />
                    <label
                      htmlFor={checkboxId}
                      className="truncate text-sm font-semibold text-slate-900 cursor-pointer"
                    >
                      {target.name}
                    </label>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700 tabular">
                      {target.imageCount} {target.imageCount === 1 ? 'image' : 'images'}
                    </span>
                    {target.swatchCount > 0 && (
                      <span className="rounded-full bg-amber-50 border border-amber-200 px-2 py-0.5 text-[11px] font-medium text-amber-800 tabular">
                        {target.swatchCount} {target.swatchCount === 1 ? 'swatch' : 'swatches'}
                      </span>
                    )}
                    {(target.textureCount ?? 0) > 0 && (
                      <span className="rounded-full bg-violet-50 border border-violet-200 px-2 py-0.5 text-[11px] font-medium text-violet-800 tabular">
                        {target.textureCount} {target.textureCount === 1 ? 'texture' : 'textures'}
                      </span>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  {target.images.map((img) => {
                    const src = `/api/visual/reference-image?path=${encodeURIComponent(
                      img.relativePath,
                    )}`;
                    return (
                      <div
                        key={img.id}
                        className="flex flex-col gap-1 rounded border border-slate-200 bg-slate-50 p-1"
                      >
                        <div className="aspect-square w-full overflow-hidden rounded bg-white">
                          <img
                            src={src}
                            alt={`${target.name} — ${img.filename}`}
                            loading="lazy"
                            className="h-full w-full object-cover"
                          />
                        </div>
                        <div className="flex items-center justify-between gap-1">
                          <span
                            className="truncate text-[10px] text-slate-600"
                            title={img.filename}
                          >
                            {img.filename}
                          </span>
                          {(() => {
                            const isIndexed = indexedImagePaths.has(img.relativePath);
                            const badgeLabel = isIndexed
                              ? img.masked
                                ? 'Masked'
                                : 'Unmasked (swatch)'
                              : img.isSwatch
                                ? 'Swatch'
                                : 'Auto-mask';
                            const badgeClass = isIndexed
                              ? img.masked
                                ? 'bg-emerald-100 text-emerald-800'
                                : 'bg-amber-100 text-amber-800'
                              : img.isSwatch
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-slate-200 text-slate-700';
                            return (
                              <div className="flex shrink-0 items-center gap-1">
                                {img.isTexture && (
                                  <span className="shrink-0 rounded bg-violet-100 px-1 py-0.25 text-[9px] font-semibold text-violet-800">
                                    Texture
                                  </span>
                                )}
                                <span
                                  className={`shrink-0 rounded px-1 py-0.25 text-[9px] font-semibold ${badgeClass}`}
                                >
                                  {badgeLabel}
                                </span>
                              </div>
                            );
                          })()}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
