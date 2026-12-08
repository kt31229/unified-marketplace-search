import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
} from 'react';
import {
  MARKETPLACE_IDS,
  MARKETPLACE_LABELS,
  sortListingsForDisplay,
  validateSearchDraft,
  type BrowserMarketplaceId,
  type ClientSortMode,
  type Listing,
  type ListingsBatchEvent,
  type MarketplaceId,
  type MarketplaceStatus,
  type MarketplaceStatusEvent,
  type RescoreResponse,
  type RunCompleteEvent,
  type SearchRunStartedEvent,
  type SortOrder,
  type UnifiedFilter,
  type VisualStatusNotice,
  type VisualTargetsResponse,
} from '../../shared/index.ts';
import { readSseStream } from '../lib/sse.ts';

function clampThresholdPercent(ratio: number): number {
  return Math.min(95, Math.max(30, Math.round(ratio * 100)));
}
import { ListingGrid } from './ListingGrid.tsx';
import type { FetchLike } from './SettingsView.tsx';
import { StatusStrip } from './StatusStrip.tsx';

function supportsAnchorPositioning(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('position-area', 'block-end')
  );
}

const FORGIVING_SCROLL_ZONE_PX = 450;

function listingKey(listing: Listing): string {
  return `${listing.marketplace}:${listing.marketplaceListingId}`;
}

export interface TriggeredSearchRequest {
  seq: number;
  keywords: string;
  unifiedFilters: UnifiedFilter;
  marketplaces: MarketplaceId[];
  sortOrder: SortOrder;
  visualMatchEnabled?: boolean;
  referenceTargetIds?: string[] | null;
}

export interface SearchViewProps {
  fetchImpl: FetchLike;
  unifiedFilters: UnifiedFilter;
  keywords: string;
  onKeywordsChange: (keywords: string) => void;
  enabledMarketplaces: MarketplaceId[];
  onEnabledMarketplacesChange: (marketplaces: MarketplaceId[]) => void;
  sortOrder: SortOrder;
  onSortOrderChange: (sortOrder: SortOrder) => void;
  visualMatchEnabled?: boolean;
  onVisualMatchEnabledChange?: (enabled: boolean) => void;
  activeReferenceTargetIds?: string[] | null;
  visualHighlightThreshold?: number;
  onVisualHighlightThresholdChange?: (threshold: number) => void;
  defaultVisualMatchThreshold?: number;
  pendingRunRequest: TriggeredSearchRequest | null;
  watchlistedKeys?: ReadonlySet<string>;
  onToggleWatchlist?: (listing: Listing) => void;
}

export function SearchView({
  fetchImpl,
  unifiedFilters,
  keywords,
  onKeywordsChange,
  enabledMarketplaces,
  onEnabledMarketplacesChange,
  sortOrder,
  onSortOrderChange,
  visualMatchEnabled = false,
  onVisualMatchEnabledChange,
  activeReferenceTargetIds,
  visualHighlightThreshold,
  onVisualHighlightThresholdChange,
  defaultVisualMatchThreshold = 0.65,
  pendingRunRequest,
  watchlistedKeys,
  onToggleWatchlist,
}: SearchViewProps) {
  const [validationError, setValidationError] = useState<string | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);

  const [searchRunId, setSearchRunId] = useState<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [loadingMoreTarget, setLoadingMoreTarget] = useState<MarketplaceId | 'all' | null>(null);
  const [isStoppingFacebook, setIsStoppingFacebook] = useState(false);
  const [retryingMarketplace, setRetryingMarketplace] = useState<MarketplaceId | null>(null);
  const [statuses, setStatuses] = useState<Partial<Record<MarketplaceId, MarketplaceStatus>>>({});
  const [listingPages, setListingPages] = useState<Listing[][]>(() => [[]]);
  const [pendingBuffer, setPendingBuffer] = useState<Listing[]>([]);
  const [newListingKeys, setNewListingKeys] = useState<Set<string>>(() => new Set());
  const [hasMoreByMp, setHasMoreByMp] = useState<Partial<Record<MarketplaceId, boolean>>>({});
  const [includeKnownShippingInPriceSort, setIncludeKnownShippingInPriceSort] = useState(false);
  const [visibleMarketplaces, setVisibleMarketplaces] = useState<Record<MarketplaceId, boolean>>({
    ebay: true,
    poshmark: true,
    mercari: true,
    facebook: true,
  });
  const [visualMatchArmedForRun, setVisualMatchArmedForRun] = useState(false);
  const [clientSortMode, setClientSortMode] = useState<ClientSortMode>(sortOrder);
  const [localVisualThresholdPct, setLocalVisualThresholdPct] = useState(() =>
    clampThresholdPercent(defaultVisualMatchThreshold),
  );
  const [visualStatusNotice, setVisualStatusNotice] = useState<VisualStatusNotice | null>(null);
  const hasAdjustedThresholdRef = useRef(false);
  const [visualPopoverOpen, setVisualPopoverOpen] = useState(false);
  const [isRescoring, setIsRescoring] = useState(false);
  const [visualTargetSummary, setVisualTargetSummary] = useState<string>('All Reference Targets');
  const visualPopoverId = useId();
  const visualTriggerRef = useRef<HTMLButtonElement | null>(null);
  const visualPopoverRef = useRef<HTMLDivElement | null>(null);
  const visualCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshVisualTargetSummary = useCallback(() => {
    fetchImpl('/api/visual/targets')
      .then(async (res) => {
        if (!res.ok) {
          return null;
        }
        return (await res.json()) as Partial<VisualTargetsResponse>;
      })
      .then((json) => {
        if (!json || !Array.isArray(json.targets)) {
          return;
        }
        const total = json.targets.length;
        if (total === 0) {
          setVisualTargetSummary('No Reference Targets found');
          return;
        }
        const activeIds =
          activeReferenceTargetIds !== undefined
            ? activeReferenceTargetIds
            : (json.activeReferenceTargetIds ?? null);
        if (!activeIds) {
          setVisualTargetSummary(`All Reference Targets (${total})`);
          return;
        }
        const activeSet = new Set(activeIds);
        const selectedCount = json.targets.filter((t) => activeSet.has(t.id)).length;
        setVisualTargetSummary(`${selectedCount} of ${total} Reference Targets selected`);
      })
      .catch(() => undefined);
  }, [fetchImpl, activeReferenceTargetIds]);

  const clearVisualCloseTimer = useCallback(() => {
    if (visualCloseTimerRef.current) {
      clearTimeout(visualCloseTimerRef.current);
      visualCloseTimerRef.current = null;
    }
  }, []);

  const openVisualPopover = useCallback(() => {
    clearVisualCloseTimer();
    refreshVisualTargetSummary();
    setVisualPopoverOpen(true);
  }, [clearVisualCloseTimer, refreshVisualTargetSummary]);

  const scheduleCloseVisualPopover = useCallback(() => {
    clearVisualCloseTimer();
    visualCloseTimerRef.current = setTimeout(() => {
      visualCloseTimerRef.current = null;
      setVisualPopoverOpen(false);
    }, 150);
  }, [clearVisualCloseTimer]);

  useEffect(() => {
    return () => clearVisualCloseTimer();
  }, [clearVisualCloseTimer]);

  const syncVisualPopoverFallbackPosition = useCallback(() => {
    const trigger = visualTriggerRef.current;
    const popover = visualPopoverRef.current;
    if (!trigger || !popover || supportsAnchorPositioning()) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const popoverWidth = popover.offsetWidth || 210;
    popover.style.top = `${rect.bottom + 6}px`;
    popover.style.left = `${Math.max(8, Math.min(rect.right - popoverWidth, window.innerWidth - popoverWidth - 8))}px`;
  }, []);

  useEffect(() => {
    refreshVisualTargetSummary();
  }, [refreshVisualTargetSummary]);

  useEffect(() => {
    const el = visualPopoverRef.current as
      | (HTMLDivElement & {
          showPopover?: () => void;
          hidePopover?: () => void;
        })
      | null;
    if (!el) {
      return;
    }
    if (visualPopoverOpen) {
      syncVisualPopoverFallbackPosition();
      if (typeof el.showPopover === 'function') {
        try {
          if (!el.matches(':popover-open')) {
            el.showPopover();
          }
        } catch {
          // Ignore in constrained environments
        }
      }
    } else if (typeof el.hidePopover === 'function') {
      try {
        if (el.matches(':popover-open')) {
          el.hidePopover();
        }
      } catch {
        // Ignore if already closed
      }
    }
  }, [visualPopoverOpen, syncVisualPopoverFallbackPosition]);

  useEffect(() => {
    if (!hasAdjustedThresholdRef.current && visualHighlightThreshold === undefined) {
      setLocalVisualThresholdPct(clampThresholdPercent(defaultVisualMatchThreshold));
    }
  }, [defaultVisualMatchThreshold, visualHighlightThreshold]);

  const visualThresholdPct =
    visualHighlightThreshold !== undefined
      ? clampThresholdPercent(visualHighlightThreshold)
      : localVisualThresholdPct;

  const activeAbortRef = useRef<AbortController | null>(null);
  const bufferLatchedRef = useRef(false);
  const listingPagesRef = useRef<Listing[][]>([[]]);
  const pendingBufferRef = useRef<Listing[]>([]);
  const lastTriggeredSeqRef = useRef<number>(0);

  listingPagesRef.current = listingPages;
  pendingBufferRef.current = pendingBuffer;

  useEffect(() => {
    const onScroll = () => {
      if (window.scrollY > FORGIVING_SCROLL_ZONE_PX) {
        bufferLatchedRef.current = true;
      }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const toggleMarketplace = (mp: MarketplaceId) => {
    const next = enabledMarketplaces.includes(mp)
      ? enabledMarketplaces.filter((item) => item !== mp)
      : [...enabledMarketplaces, mp];
    onEnabledMarketplacesChange(next);
  };

  const mergeIntoGrid = (
    incoming: readonly Listing[],
    options: {
      markAsNew?: boolean;
      replaceMarketplace?: MarketplaceId;
      targetPageIndex?: number;
    } = {},
  ) => {
    const basePages = options.replaceMarketplace
      ? listingPagesRef.current.map((page) =>
          page.filter((item) => item.marketplace !== options.replaceMarketplace),
        )
      : listingPagesRef.current.map((page) => [...page]);
    if (basePages.length === 0) {
      basePages.push([]);
    }

    const existingKeys = new Set(basePages.flat().map(listingKey));
    const pageIndex = options.targetPageIndex ?? 0;
    while (basePages.length <= pageIndex) {
      basePages.push([]);
    }
    const targetPage = basePages[pageIndex]!;
    const addedKeys: string[] = [];
    for (const item of incoming) {
      const key = listingKey(item);
      if (!existingKeys.has(key)) {
        existingKeys.add(key);
        targetPage.push(item);
        addedKeys.push(key);
      }
    }
    listingPagesRef.current = basePages;
    setListingPages(basePages);

    if (options.markAsNew && addedKeys.length > 0) {
      setNewListingKeys((prev) => {
        const next = new Set(prev);
        for (const key of addedKeys) {
          next.add(key);
        }
        return next;
      });
    }
  };

  const handleSseEvent = (
    event: string,
    data: unknown,
    options: {
      replaceMarketplace?: MarketplaceId;
      bypassBuffer?: boolean;
      markAsNew?: boolean;
      targetPageIndex?: number;
    } = {},
  ) => {
    if (event === 'run_started') {
      const payload = data as SearchRunStartedEvent;
      setSearchRunId(payload.searchRunId);
      setStatuses(payload.statuses);
      if (payload.visualStatus) {
        setVisualStatusNotice(payload.visualStatus);
      }
      listingPagesRef.current = [[]];
      pendingBufferRef.current = [];
      bufferLatchedRef.current = false;
      setListingPages([[]]);
      setPendingBuffer([]);
      setNewListingKeys(new Set());
      setHasMoreByMp({});
      setIsStoppingFacebook(false);
      setVisibleMarketplaces({
        ebay: true,
        poshmark: true,
        mercari: true,
        facebook: true,
      });
      return;
    }

    if (event === 'marketplace_status') {
      const payload = data as MarketplaceStatusEvent;
      setStatuses((prev) => ({
        ...prev,
        [payload.status.marketplace]: payload.status,
      }));
      return;
    }

    if (event === 'listings_batch') {
      const payload = data as ListingsBatchEvent;
      if (payload.visualStatus) {
        setVisualStatusNotice(payload.visualStatus);
      }
      setHasMoreByMp((prev) => ({
        ...prev,
        [payload.marketplace]: payload.hasMore,
      }));

      if (!options.bypassBuffer) {
        if (window.scrollY > FORGIVING_SCROLL_ZONE_PX) {
          bufferLatchedRef.current = true;
        }
        const shouldBuffer = bufferLatchedRef.current || pendingBufferRef.current.length > 0;
        if (shouldBuffer) {
          const knownKeys = new Set([
            ...listingPagesRef.current.flat().map(listingKey),
            ...pendingBufferRef.current.map(listingKey),
          ]);
          const appended = [...pendingBufferRef.current];
          for (const item of payload.listings) {
            const key = listingKey(item);
            if (!knownKeys.has(key)) {
              knownKeys.add(key);
              appended.push(item);
            }
          }
          pendingBufferRef.current = appended;
          setPendingBuffer(appended);
          return;
        }
      }

      mergeIntoGrid(payload.listings, {
        markAsNew: options.markAsNew,
        replaceMarketplace: options.replaceMarketplace,
        targetPageIndex: options.targetPageIndex,
      });
      return;
    }

    if (event === 'run_complete') {
      const payload = data as RunCompleteEvent;
      setStatuses((prev) => ({ ...prev, ...payload.statuses }));
      if (payload.visualStatus) {
        setVisualStatusNotice(payload.visualStatus);
      }
    }
  };

  const handleFlushPendingBuffer = () => {
    const buffered = pendingBufferRef.current;
    if (buffered.length === 0) {
      return;
    }
    mergeIntoGrid(buffered, { markAsNew: true });
    pendingBufferRef.current = [];
    setPendingBuffer([]);
    bufferLatchedRef.current = window.scrollY > FORGIVING_SCROLL_ZONE_PX;
  };

  const runSearch = async (refresh: boolean, override?: Omit<TriggeredSearchRequest, 'seq'>) => {
    const params = override ?? {
      keywords,
      unifiedFilters,
      marketplaces: enabledMarketplaces,
      sortOrder,
    };

    const err = validateSearchDraft(params);
    if (err) {
      setValidationError(err);
      return;
    }

    const effectiveVisualMatchEnabled = override?.visualMatchEnabled ?? visualMatchEnabled;
    const effectiveTargetIds =
      override?.referenceTargetIds !== undefined
        ? override.referenceTargetIds
        : activeReferenceTargetIds;

    setValidationError(null);
    setSessionNotice(null);
    setVisualStatusNotice(null);
    setVisualMatchArmedForRun(effectiveVisualMatchEnabled);
    setClientSortMode(effectiveVisualMatchEnabled ? 'visual_match' : params.sortOrder);
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    setIsStreaming(true);
    try {
      const response = await fetchImpl('/api/searches/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          keywords: params.keywords.trim(),
          unifiedFilters: params.unifiedFilters,
          marketplaces: params.marketplaces,
          sortOrder: params.sortOrder,
          refresh,
          ...(effectiveVisualMatchEnabled
            ? {
                visualMatch: {
                  enabled: true,
                  ...(Array.isArray(effectiveTargetIds)
                    ? { referenceTargetIds: effectiveTargetIds }
                    : {}),
                },
              }
            : {}),
        }),
      });

      if (!response.ok) {
        const errJson = (await response.json().catch(() => ({}))) as { error?: string };
        setValidationError(errJson.error ?? `Search failed (${response.status}).`);
        return;
      }

      await readSseStream(response, ({ event, data }) => {
        handleSseEvent(event, data);
      });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        setValidationError(error instanceof Error ? error.message : 'Search failed.');
      }
    } finally {
      if (activeAbortRef.current === controller) {
        setIsStreaming(false);
      }
    }
  };

  useEffect(() => {
    if (!pendingRunRequest || pendingRunRequest.seq === lastTriggeredSeqRef.current) {
      return;
    }
    lastTriggeredSeqRef.current = pendingRunRequest.seq;
    void runSearch(false, pendingRunRequest);
  });

  const isLoadingMore = loadingMoreTarget !== null;

  const handleLoadMore = async (marketplace?: MarketplaceId) => {
    if (!searchRunId || loadingMoreTarget !== null) {
      return;
    }
    if (marketplace) {
      if (statuses[marketplace]?.runStatus === 'running') {
        return;
      }
    } else if (isStreaming) {
      return;
    }
    setLoadingMoreTarget(marketplace ?? 'all');
    let receivedBatchForTarget = false;
    let loadMorePageIndex: number | null = null;
    try {
      const response = await fetchImpl(`/api/searches/${searchRunId}/load-more`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(marketplace ? { marketplace } : {}),
      });
      if (!response.ok) {
        const errJson = (await response.json().catch(() => ({}))) as { error?: string };
        setValidationError(errJson.error ?? `Load more failed (${response.status}).`);
        return;
      }
      await readSseStream(response, ({ event, data }) => {
        if (event === 'listings_batch') {
          if (loadMorePageIndex === null) {
            loadMorePageIndex = listingPagesRef.current.length;
          }
          if (marketplace && (data as ListingsBatchEvent).marketplace === marketplace) {
            receivedBatchForTarget = true;
          }
        }
        handleSseEvent(event, data, {
          bypassBuffer: true,
          markAsNew: true,
          targetPageIndex: loadMorePageIndex ?? undefined,
        });
      });
      if (marketplace && !receivedBatchForTarget) {
        setHasMoreByMp((prev) => ({ ...prev, [marketplace]: false }));
      }
    } finally {
      setLoadingMoreTarget(null);
    }
  };

  const handleRescoreLoadedListings = async () => {
    if (!searchRunId || allListings.length === 0 || isRescoring) {
      return;
    }
    setIsRescoring(true);
    setValidationError(null);
    try {
      const response = await fetchImpl(`/api/searches/${searchRunId}/rescore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          activeReferenceTargetIds !== undefined
            ? { referenceTargetIds: activeReferenceTargetIds }
            : {},
        ),
      });
      if (!response.ok) {
        const errJson = (await response.json().catch(() => ({}))) as { error?: string };
        setValidationError(errJson.error ?? `Re-score failed (${response.status}).`);
        return;
      }
      const json = (await response.json()) as RescoreResponse;
      const updatedByKey = new Map(json.listings.map((item) => [listingKey(item), item]));
      setListingPages((prev) =>
        prev.map((page) => page.map((item) => updatedByKey.get(listingKey(item)) ?? item)),
      );
      setPendingBuffer((prev) => prev.map((item) => updatedByKey.get(listingKey(item)) ?? item));
      setVisualMatchArmedForRun(true);
      setClientSortMode('visual_match');
      setVisualStatusNotice(json.visualStatus ?? null);
      setVisualPopoverOpen(false);
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : 'Re-score failed.');
    } finally {
      setIsRescoring(false);
    }
  };

  const handleRetryMarketplace = async (mp: MarketplaceId) => {
    if (!searchRunId) {
      return;
    }
    setRetryingMarketplace(mp);
    setHasMoreByMp((prev) => ({ ...prev, [mp]: false }));
    setVisibleMarketplaces((prev) => ({ ...prev, [mp]: true }));
    if (!enabledMarketplaces.includes(mp)) {
      onEnabledMarketplacesChange([...enabledMarketplaces, mp]);
    }
    try {
      const response = await fetchImpl(`/api/searches/${searchRunId}/retry/${mp}`, {
        method: 'POST',
      });
      if (!response.ok) {
        const errJson = (await response.json().catch(() => ({}))) as { error?: string };
        setValidationError(errJson.error ?? `Retry failed (${response.status}).`);
        return;
      }
      await readSseStream(response, ({ event, data }) => {
        handleSseEvent(event, data, { replaceMarketplace: mp, bypassBuffer: true });
      });
    } finally {
      setRetryingMarketplace(null);
    }
  };

  const handleStopFacebook = async () => {
    if (!searchRunId || isStoppingFacebook) {
      return;
    }
    setIsStoppingFacebook(true);
    try {
      const response = await fetchImpl(`/api/searches/${searchRunId}/stop-facebook`, {
        method: 'POST',
      });
      if (response.ok) {
        const json = (await response.json().catch(() => null)) as {
          status?: MarketplaceStatus | null;
        } | null;
        if (json?.status) {
          setStatuses((prev) => ({
            ...prev,
            facebook: json.status!,
          }));
        }
      }
    } finally {
      setIsStoppingFacebook(false);
    }
  };

  const handlePostRunMarketplaceToggle = (mp: MarketplaceId) => {
    if (statuses[mp]) {
      setVisibleMarketplaces((prev) => ({ ...prev, [mp]: !prev[mp] }));
      return;
    }
    void handleRetryMarketplace(mp);
  };

  const handleOpenBrowserSession = async (mp: BrowserMarketplaceId, url?: string) => {
    setSessionNotice(null);
    const response = await fetchImpl(`/api/browser/${mp}/open-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(url ? { url } : {}),
    });
    if (!response.ok) {
      const errJson = (await response.json().catch(() => ({}))) as { error?: string };
      setSessionNotice(
        errJson.error ?? `Could not open ${MARKETPLACE_LABELS[mp]} browser session.`,
      );
      return;
    }
    setSessionNotice(`Opened ${MARKETPLACE_LABELS[mp]} browser session.`);
  };

  const allListings = listingPages.flat();
  const countsByMarketplace: Record<MarketplaceId, number> = {
    ebay: 0,
    poshmark: 0,
    mercari: 0,
    facebook: 0,
  };
  for (const item of allListings) {
    countsByMarketplace[item.marketplace] += 1;
  }

  const hasAnyVisualMatch = allListings.some((item) => Boolean(item.visualMatch));
  const showVisualControls = visualMatchArmedForRun || hasAnyVisualMatch;
  const activeSortMode: ClientSortMode = showVisualControls ? clientSortMode : sortOrder;
  const visibleListings = allListings.filter((item) => visibleMarketplaces[item.marketplace]);

  const sortedListings =
    activeSortMode === 'relevance' || activeSortMode === 'newest'
      ? listingPages.flatMap((page) =>
          sortListingsForDisplay(
            page.filter((item) => visibleMarketplaces[item.marketplace]),
            activeSortMode,
            { includeKnownShippingInPriceSort },
          ),
        )
      : sortListingsForDisplay(visibleListings, activeSortMode, {
          includeKnownShippingInPriceSort,
        });
  const highlightedVisualMatchCount = visibleListings.filter(
    (item) => item.visualMatch && Math.round(item.visualMatch.score * 100) >= visualThresholdPct,
  ).length;
  const hasAnyMore = Object.values(hasMoreByMp).some(Boolean);

  const handleSortOrderChange = (nextSortOrder: SortOrder) => {
    onSortOrderChange(nextSortOrder);
    if (!visualMatchEnabled) {
      setClientSortMode(nextSortOrder);
    }
    if (searchRunId !== null && keywords.trim().length > 0 && enabledMarketplaces.length > 0) {
      void runSearch(false, {
        keywords,
        unifiedFilters,
        marketplaces: enabledMarketplaces,
        sortOrder: nextSortOrder,
      });
    }
  };

  return (
    <div className="flex flex-col gap-3.5">
      <section className="panel-box flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="m-0 text-lg font-semibold text-slate-900">Search Workbench</h1>
          <label className="flex items-center gap-2 text-xs font-medium text-slate-700">
            <span>Sort order</span>
            <select
              aria-label="Sort order"
              value={sortOrder}
              onChange={(e) => handleSortOrderChange(e.target.value as SortOrder)}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800"
            >
              <option value="relevance">Relevance</option>
              <option value="newest">Newest</option>
              <option value="price_asc">Price: Low to High</option>
              <option value="price_desc">Price: High to Low</option>
            </select>
          </label>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch(false);
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <input
            type="text"
            aria-label="Search keywords"
            placeholder="Search secondhand Listings (e.g. patagonia nano puff)..."
            value={keywords}
            onChange={(e) => onKeywordsChange(e.target.value)}
            className="min-w-[220px] flex-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900"
          />
          <button
            type="submit"
            disabled={isStreaming}
            className="rounded-md bg-blue-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
          >
            {isStreaming ? 'Searching...' : 'Search'}
          </button>
          <button
            type="button"
            disabled={isStreaming}
            onClick={() => void runSearch(true)}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            Refresh
          </button>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            className="flex flex-wrap items-center gap-2"
            role="group"
            aria-label="Target Marketplaces"
          >
            <span className="text-xs font-semibold text-slate-600">Marketplaces:</span>
            {MARKETPLACE_IDS.map((mp) => {
              const active = enabledMarketplaces.includes(mp);
              return (
                <button
                  key={mp}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleMarketplace(mp)}
                  className="mp-arm-btn"
                >
                  {MARKETPLACE_LABELS[mp]}
                </button>
              );
            })}
          </div>

          <span
            className="relative inline-flex items-center"
            onMouseEnter={openVisualPopover}
            onMouseLeave={scheduleCloseVisualPopover}
            onFocus={openVisualPopover}
            onBlur={(e: FocusEvent<HTMLSpanElement>) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                clearVisualCloseTimer();
                setVisualPopoverOpen(false);
              }
            }}
            onKeyDown={(e: KeyboardEvent<HTMLSpanElement>) => {
              if (e.key === 'Escape') {
                clearVisualCloseTimer();
                setVisualPopoverOpen(false);
              }
            }}
          >
            <button
              ref={visualTriggerRef}
              type="button"
              aria-pressed={visualMatchEnabled}
              aria-describedby={visualPopoverId}
              {...({ interestfor: visualPopoverId } as Record<string, string>)}
              style={{ anchorName: '--visual-match-trigger' } as CSSProperties}
              onClick={() => onVisualMatchEnabledChange?.(!visualMatchEnabled)}
              className="mp-arm-btn"
            >
              Visual Match
            </button>

            <div
              ref={visualPopoverRef}
              id={visualPopoverId}
              role="region"
              aria-label="Visual Match options"
              hidden={!visualPopoverOpen}
              {...({ popover: 'manual' } as Record<string, string>)}
              style={{ positionAnchor: '--visual-match-trigger' } as CSSProperties}
              onMouseEnter={openVisualPopover}
              onMouseLeave={scheduleCloseVisualPopover}
              className={
                visualPopoverOpen
                  ? 'visual-rescore-popover :popover-open'
                  : 'visual-rescore-popover'
              }
            >
              <div className="text-xs font-medium text-slate-700">{visualTargetSummary}</div>
              <button
                type="button"
                disabled={!searchRunId || allListings.length === 0 || isRescoring}
                onClick={() => void handleRescoreLoadedListings()}
                className="rounded-md bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
              >
                {isRescoring ? 'Re-scoring...' : 'Re-score loaded Listings'}
              </button>
            </div>
          </span>
        </div>

        {validationError && (
          <div role="alert" className="validation-msg">
            {validationError}
          </div>
        )}

        {sessionNotice && (
          <div role="status" className="text-xs text-slate-700">
            {sessionNotice}
          </div>
        )}

        {visualStatusNotice?.message && (
          <div
            role="status"
            className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
          >
            {visualStatusNotice.message}
          </div>
        )}
      </section>

      {searchRunId && (
        <>
          <StatusStrip
            statuses={statuses}
            hasMoreByMp={hasMoreByMp}
            retryingMarketplace={retryingMarketplace}
            loadingMoreTarget={loadingMoreTarget}
            isStoppingFacebook={isStoppingFacebook}
            onRetry={(mp) => void handleRetryMarketplace(mp)}
            onLoadMoreMarketplace={(mp) => void handleLoadMore(mp)}
            onStopFacebook={() => void handleStopFacebook()}
            onOpenBrowserSession={(mp, url) => void handleOpenBrowserSession(mp, url)}
          />

          <div className="toolbar-bar">
            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label="Filter visible Marketplaces"
            >
              <span className="text-xs font-semibold text-slate-600">Show Marketplaces:</span>
              {MARKETPLACE_IDS.map((mp) => {
                const queried = Boolean(statuses[mp]);
                const pressed = queried && visibleMarketplaces[mp];
                return (
                  <button
                    key={mp}
                    type="button"
                    data-vis-mp={mp}
                    aria-pressed={pressed}
                    disabled={retryingMarketplace === mp || (!queried && !searchRunId)}
                    title={
                      queried
                        ? `Toggle ${MARKETPLACE_LABELS[mp]} visibility`
                        : `Query ${MARKETPLACE_LABELS[mp]} now`
                    }
                    onClick={() => handlePostRunMarketplaceToggle(mp)}
                    className="toggle-pill"
                  >
                    {MARKETPLACE_LABELS[mp]}{' '}
                    <span className="tabular">
                      ({queried ? countsByMarketplace[mp] : 'Not queried'})
                    </span>
                  </button>
                );
              })}
            </div>

            <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={includeKnownShippingInPriceSort}
                onChange={(e) => setIncludeKnownShippingInPriceSort(e.target.checked)}
              />
              <span>Include known shipping in price sort</span>
            </label>

            {showVisualControls && (
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700">
                  <span>Display sort</span>
                  <select
                    aria-label="Display sort"
                    value={clientSortMode}
                    onChange={(e) => setClientSortMode(e.target.value as ClientSortMode)}
                    className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-800"
                  >
                    <option value="visual_match">Visual Match</option>
                    <option value="relevance">Relevance</option>
                    <option value="newest">Newest</option>
                    <option value="price_asc">Price: Low to High</option>
                    <option value="price_desc">Price: High to Low</option>
                  </select>
                </label>

                <label className="flex items-center gap-2 text-xs font-medium text-slate-700">
                  <span>Highlight threshold</span>
                  <input
                    type="range"
                    aria-label="Highlight threshold"
                    min={30}
                    max={95}
                    step={1}
                    value={visualThresholdPct}
                    onChange={(e) => {
                      hasAdjustedThresholdRef.current = true;
                      const nextPct = Number(e.target.value);
                      setLocalVisualThresholdPct(nextPct);
                      onVisualHighlightThresholdChange?.(nextPct / 100);
                    }}
                    className="w-24 accent-blue-600"
                  />
                </label>
                <span className="text-xs font-semibold text-slate-700 tabular">
                  {highlightedVisualMatchCount}{' '}
                  {highlightedVisualMatchCount === 1 ? 'match' : 'matches'} ≥ {visualThresholdPct}%
                </span>
              </div>
            )}
          </div>

          <ListingGrid
            listings={sortedListings}
            watchlistedKeys={watchlistedKeys}
            onToggleWatchlist={onToggleWatchlist}
            newListingKeys={newListingKeys}
            visualThreshold={visualThresholdPct / 100}
          />

          <footer className="panel-box flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-slate-600 tabular">
              Showing {sortedListings.length} {sortedListings.length === 1 ? 'Listing' : 'Listings'}
            </span>
            <button
              type="button"
              disabled={!hasAnyMore || isLoadingMore || isStreaming}
              onClick={() => void handleLoadMore()}
              className="rounded-md border border-slate-300 bg-white px-4 py-1.5 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              {isLoadingMore
                ? 'Loading more...'
                : hasAnyMore
                  ? 'Load more Listings'
                  : 'No more Listings'}
            </button>
          </footer>
        </>
      )}

      {pendingBuffer.length > 0 && (
        <button
          id="scroll-merge-pill"
          type="button"
          className="merge-pill"
          onClick={handleFlushPendingBuffer}
        >
          +{pendingBuffer.length} new {pendingBuffer.length === 1 ? 'Listing' : 'Listings'} — Click
          to merge
        </button>
      )}
    </div>
  );
}
