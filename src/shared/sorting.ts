import {
  type Listing,
  MARKETPLACE_IDS,
  type MarketplaceId,
  type SortOrder,
  type WatchlistEntry,
  type WatchlistSortOrder,
} from './schemas.ts';

export type ClientSortMode = SortOrder | 'visual_match' | 'visual_match_newest';

export interface SortListingsOptions {
  includeKnownShippingInPriceSort?: boolean;
  visualMatchThreshold?: number;
}

const DEFAULT_VISUAL_MATCH_THRESHOLD = 0.65;

/**
 * Compares a Visual Match score against a Match Threshold using rounded integer percentages
 * so score pill highlighting, match counts, and threshold-bucketed sorting always agree.
 */
export function isVisualMatchAtOrAboveThreshold(
  score: number,
  threshold = DEFAULT_VISUAL_MATCH_THRESHOLD,
): boolean {
  return Math.round(score * 100) >= Math.round(threshold * 100);
}

function getEffectivePrice(listing: Listing, includeKnownShippingInPriceSort: boolean): number {
  if (!includeKnownShippingInPriceSort) {
    return listing.price;
  }
  return listing.price + (listing.shippingPrice ?? 0);
}

function getTotalPriceTieBreaker(listing: Listing): { hasKnownTotal: boolean; total: number } {
  const hasKnownTotal = listing.shippingPrice !== null;
  return {
    hasKnownTotal,
    total: listing.price + (listing.shippingPrice ?? 0),
  };
}

function roundRobinInterleave(streams: readonly (readonly Listing[])[]): Listing[] {
  const result: Listing[] = [];
  let index = 0;
  let added = true;
  while (added) {
    added = false;
    for (const stream of streams) {
      const next = stream[index];
      if (next) {
        result.push(next);
        added = true;
      }
    }
    index += 1;
  }
  return result;
}

function buildMarketplaceRelevanceStream(bucket: Listing[]): Listing[] {
  const hasSubStreams = bucket.some((item) => Boolean(item.hubSlug));
  if (!hasSubStreams) {
    return [...bucket].sort((a, b) => a.adapterRank - b.adapterRank);
  }

  const hubBuckets = new Map<string, Listing[]>();
  for (const item of bucket) {
    const key = item.hubSlug ?? '';
    let list = hubBuckets.get(key);
    if (!list) {
      list = [];
      hubBuckets.set(key, list);
    }
    list.push(item);
  }

  for (const list of hubBuckets.values()) {
    list.sort((a, b) => a.adapterRank - b.adapterRank);
  }

  return roundRobinInterleave(Array.from(hubBuckets.values()));
}

/**
 * Merges and sorts Listings across Marketplaces according to ADR-0004 invariants:
 * - relevance: deterministic round-robin interleaving by adapterRank across active Marketplaces
 *   and across Facebook City Hubs (hubSlug) within Facebook's stream
 * - newest: global listedAt descending (null listedAt placed after timestamped Listings, ordered by adapterRank)
 * - price_asc / price_desc: base price (or price + known shipping when enabled), tie-broken by known total price
 */
export function sortListings(
  listings: readonly Listing[],
  sortOrder: SortOrder,
  options: SortListingsOptions = {},
): Listing[] {
  const includeKnownShippingInPriceSort = options.includeKnownShippingInPriceSort ?? false;

  if (sortOrder === 'relevance') {
    const buckets = new Map<MarketplaceId, Listing[]>();
    for (const mp of MARKETPLACE_IDS) {
      buckets.set(mp, []);
    }
    for (const listing of listings) {
      const bucket = buckets.get(listing.marketplace);
      if (bucket) {
        bucket.push(listing);
      }
    }

    const streams = MARKETPLACE_IDS.map((mp) =>
      buildMarketplaceRelevanceStream(buckets.get(mp) ?? []),
    );
    return roundRobinInterleave(streams);
  }

  const copy = [...listings];

  if (sortOrder === 'newest') {
    copy.sort((a, b) => {
      const timeA = a.listedAt ? Date.parse(a.listedAt) : Number.NaN;
      const timeB = b.listedAt ? Date.parse(b.listedAt) : Number.NaN;
      const validA = Number.isFinite(timeA);
      const validB = Number.isFinite(timeB);
      if (validA && validB) {
        if (timeB !== timeA) {
          return timeB - timeA;
        }
      } else if (validA !== validB) {
        return validA ? -1 : 1;
      }
      const rankDiff = a.adapterRank - b.adapterRank;
      if (rankDiff !== 0) {
        return rankDiff;
      }
      return MARKETPLACE_IDS.indexOf(a.marketplace) - MARKETPLACE_IDS.indexOf(b.marketplace);
    });
    return copy;
  }

  const direction = sortOrder === 'price_asc' ? 1 : -1;
  copy.sort((a, b) => {
    const primaryDiff =
      (getEffectivePrice(a, includeKnownShippingInPriceSort) -
        getEffectivePrice(b, includeKnownShippingInPriceSort)) *
      direction;
    if (primaryDiff !== 0) {
      return primaryDiff;
    }

    const tieA = getTotalPriceTieBreaker(a);
    const tieB = getTotalPriceTieBreaker(b);
    if (tieA.hasKnownTotal !== tieB.hasKnownTotal) {
      return tieA.hasKnownTotal ? -1 : 1;
    }
    const tieDiff = (tieA.total - tieB.total) * direction;
    if (tieDiff !== 0) {
      return tieDiff;
    }

    const rankDiff = a.adapterRank - b.adapterRank;
    if (rankDiff !== 0) {
      return rankDiff;
    }
    return MARKETPLACE_IDS.indexOf(a.marketplace) - MARKETPLACE_IDS.indexOf(b.marketplace);
  });

  return copy;
}

/**
 * Compares two Listings by `listedAt` descending, placing valid timestamps before `null`/unparseable ones.
 * Returns `null` when both have equal or both lack valid timestamps.
 */
function compareListedAtDesc(a: Listing, b: Listing): number | null {
  const timeA = a.listedAt ? Date.parse(a.listedAt) : Number.NaN;
  const timeB = b.listedAt ? Date.parse(b.listedAt) : Number.NaN;
  const validA = Number.isFinite(timeA);
  const validB = Number.isFinite(timeB);
  if (validA && validB) {
    if (timeB !== timeA) {
      return timeB - timeA;
    }
    return null;
  }
  if (validA !== validB) {
    return validA ? -1 : 1;
  }
  return null;
}

function compareAdapterFallback(a: Listing, b: Listing): number {
  const rankDiff = a.adapterRank - b.adapterRank;
  if (rankDiff !== 0) {
    return rankDiff;
  }
  const mpDiff = MARKETPLACE_IDS.indexOf(a.marketplace) - MARKETPLACE_IDS.indexOf(b.marketplace);
  if (mpDiff !== 0) {
    return mpDiff;
  }
  return a.marketplaceListingId.localeCompare(b.marketplaceListingId);
}

/**
 * Post-fetch display sorting supporting native SortOrder modes plus client-only visual modes:
 * - `'visual_match'`: globally descending by `visualMatch.score` with unscored Listings at the bottom.
 * - `'visual_match_newest'`: buckets `>= Match Threshold` above `< Match Threshold`, sorts each bucket
 *   by `listedAt` descending (tie-broken by `visualMatch.score` desc), and places unscored Listings last.
 */
export function sortListingsForDisplay(
  listings: readonly Listing[],
  sortMode: ClientSortMode,
  options: SortListingsOptions = {},
): Listing[] {
  if (sortMode !== 'visual_match' && sortMode !== 'visual_match_newest') {
    return sortListings(listings, sortMode, options);
  }

  const copy = [...listings];

  if (sortMode === 'visual_match') {
    copy.sort((a, b) => {
      const scoreA = a.visualMatch?.score;
      const scoreB = b.visualMatch?.score;
      if (scoreA != null && scoreB != null) {
        if (scoreB !== scoreA) {
          return scoreB - scoreA;
        }
      } else if (scoreA != null || scoreB != null) {
        return scoreA != null ? -1 : 1;
      }

      return compareAdapterFallback(a, b);
    });
    return copy;
  }

  const threshold = options.visualMatchThreshold ?? DEFAULT_VISUAL_MATCH_THRESHOLD;
  const getTier = (listing: Listing): number => {
    if (listing.visualMatch == null) {
      return 2;
    }
    return isVisualMatchAtOrAboveThreshold(listing.visualMatch.score, threshold) ? 0 : 1;
  };

  copy.sort((a, b) => {
    const tierDiff = getTier(a) - getTier(b);
    if (tierDiff !== 0) {
      return tierDiff;
    }

    if (a.visualMatch != null && b.visualMatch != null) {
      const timeDiff = compareListedAtDesc(a, b);
      if (timeDiff !== null) {
        return timeDiff;
      }
      if (b.visualMatch.score !== a.visualMatch.score) {
        return b.visualMatch.score - a.visualMatch.score;
      }
    }

    return compareAdapterFallback(a, b);
  });
  return copy;
}

/**
 * Sorts Watchlist Entries by newest saved (default) or base price,
 * always pushing entries with null prices to the bottom.
 */
export function sortWatchlistEntries(
  entries: readonly WatchlistEntry[],
  sortOrder: WatchlistSortOrder = 'saved_desc',
): WatchlistEntry[] {
  const copy = [...entries];

  const compareSavedDesc = (a: WatchlistEntry, b: WatchlistEntry): number => {
    const diff = Date.parse(b.savedAt) - Date.parse(a.savedAt);
    if (diff !== 0 && !Number.isNaN(diff)) {
      return diff;
    }
    return b.savedAt.localeCompare(a.savedAt);
  };

  if (sortOrder === 'saved_desc') {
    copy.sort(compareSavedDesc);
    return copy;
  }

  const direction = sortOrder === 'price_asc' ? 1 : -1;
  copy.sort((a, b) => {
    if (a.price == null && b.price == null) {
      return compareSavedDesc(a, b);
    }
    if (a.price == null) {
      return 1;
    }
    if (b.price == null) {
      return -1;
    }
    const diff = (a.price - b.price) * direction;
    if (diff !== 0) {
      return diff;
    }
    return compareSavedDesc(a, b);
  });

  return copy;
}
