import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MarketplaceAdapter } from '../../src/server/adapters/types.ts';
import { type AppInstance, createApp } from '../../src/server/app.ts';
import type {
  VisionSidecarProcessHandle,
  VisionSidecarScoreMatch,
  VisionSidecarScoreRequest,
  VisionSidecarTransport,
} from '../../src/server/vision-sidecar-manager.ts';
import {
  createDefaultUnifiedFilter,
  type Listing,
  ListingSchema,
  type MarketplaceId,
  SearchRequestSchema,
  SortOrderSchema,
  sortListingsForDisplay,
  VisualMatchSchema,
} from '../../src/shared/index.ts';

function makeListing(overrides: Partial<Listing> & { marketplaceListingId: string }): Listing {
  return {
    marketplace: 'ebay',
    url: `https://example.com/item/${overrides.marketplaceListingId}`,
    title: `Item ${overrides.marketplaceListingId}`,
    price: 25,
    shippingPrice: 0,
    shippingType: 'free',
    listingFormat: 'fixed_price',
    bidCount: null,
    buyNowPrice: null,
    thumbnailUrl: `https://images.example.com/${overrides.marketplaceListingId}.jpg`,
    conditionLabel: 'Good',
    locationLabel: null,
    listedAt: '2026-12-01T00:00:00Z',
    adapterRank: 0,
    ...overrides,
  };
}

describe('VisualMatch schemas and post-fetch sorting', () => {
  it('validates VisualMatchSchema, optional Listing.visualMatch, and SearchRequest.visualMatch while keeping SortOrder decoupled', () => {
    expect(SortOrderSchema.safeParse('visual_match').success).toBe(false);
    expect(SortOrderSchema.safeParse('visual_match_newest').success).toBe(false);

    const parsedMatch = VisualMatchSchema.parse({
      score: 0.84,
      patchScore: 0.88,
      colorScore: 0.72,
      targetId: 'polar-bears',
      targetName: 'Polar Bears Fleece',
      referenceImageId: 'img-1',
      referenceImageRelativePath: 'polar-bears/front.jpg',
      matchedPhotoUrl: 'https://images.example.com/1-photo-2.jpg',
      matchedPhotoIndex: 1,
    });
    expect(parsedMatch.score).toBe(0.84);

    const parsedListing = ListingSchema.parse(
      makeListing({
        marketplaceListingId: '1',
        visualMatch: parsedMatch,
      }),
    );
    expect(parsedListing.visualMatch?.targetName).toBe('Polar Bears Fleece');

    const parsedReq = SearchRequestSchema.parse({
      keywords: 'fleece pajamas',
      unifiedFilters: {},
      marketplaces: ['ebay'],
      visualMatch: { enabled: true, referenceTargetIds: ['polar-bears'] },
    });
    expect(parsedReq.visualMatch).toEqual({
      enabled: true,
      referenceTargetIds: ['polar-bears'],
    });
  });

  it('accepts optional backward-compatible localScore and localMatcher on VisualMatchSchema', () => {
    const baseMatch = {
      score: 0.84,
      patchScore: 0.88,
      colorScore: 0.72,
      targetId: 'polar-bears',
      targetName: 'Polar Bears Fleece',
      referenceImageId: 'img-1',
      referenceImageRelativePath: 'polar-bears/front.jpg',
      matchedPhotoUrl: 'https://images.example.com/1-photo-2.jpg',
      matchedPhotoIndex: 1,
    };

    const withStage2 = VisualMatchSchema.parse({
      ...baseMatch,
      localScore: 0.81,
      localMatcher: 'ALIKED+LightGlue',
    });
    expect(withStage2.localScore).toBe(0.81);
    expect(withStage2.localMatcher).toBe('ALIKED+LightGlue');

    const withSkippedStage2 = VisualMatchSchema.parse({
      ...baseMatch,
      localScore: null,
      localMatcher: 'ALIKED+LightGlue',
    });
    expect(withSkippedStage2.localScore).toBeNull();
    expect(withSkippedStage2.localMatcher).toBe('ALIKED+LightGlue');

    const legacy = VisualMatchSchema.parse(baseMatch);
    expect(legacy.localScore).toBeUndefined();
    expect(legacy.localMatcher).toBeUndefined();

    expect(VisualMatchSchema.safeParse({ ...baseMatch, localScore: -0.1 }).success).toBe(false);
    expect(VisualMatchSchema.safeParse({ ...baseMatch, localScore: 1.2 }).success).toBe(false);
    expect(VisualMatchSchema.safeParse({ ...baseMatch, localMatcher: '' }).success).toBe(false);
  });

  it('sorts globally descending by visualMatch.score with unscored Listings at the bottom and deterministic tie-breakers', () => {
    const low = makeListing({
      marketplace: 'ebay',
      marketplaceListingId: 'low',
      adapterRank: 0,
      visualMatch: {
        score: 0.42,
        patchScore: 0.45,
        colorScore: 0.35,
        targetId: 't1',
        targetName: 'T1',
        referenceImageId: 'r1',
        referenceImageRelativePath: 't1/a.jpg',
        matchedPhotoUrl: 'https://images.example.com/low.jpg',
        matchedPhotoIndex: 0,
      },
    });
    const unscored = makeListing({
      marketplace: 'poshmark',
      marketplaceListingId: 'unscored',
      adapterRank: 0,
    });
    const high = makeListing({
      marketplace: 'mercari',
      marketplaceListingId: 'high',
      adapterRank: 2,
      visualMatch: {
        score: 0.91,
        patchScore: 0.94,
        colorScore: 0.82,
        targetId: 't1',
        targetName: 'T1',
        referenceImageId: 'r1',
        referenceImageRelativePath: 't1/a.jpg',
        matchedPhotoUrl: 'https://images.example.com/high.jpg',
        matchedPhotoIndex: 0,
      },
    });
    const tieEbay = makeListing({
      marketplace: 'ebay',
      marketplaceListingId: 'tie-ebay',
      adapterRank: 1,
      visualMatch: {
        score: 0.75,
        patchScore: 0.75,
        colorScore: 0.75,
        targetId: 't1',
        targetName: 'T1',
        referenceImageId: 'r1',
        referenceImageRelativePath: 't1/a.jpg',
        matchedPhotoUrl: 'https://images.example.com/tie-ebay.jpg',
        matchedPhotoIndex: 0,
      },
    });
    const tiePosh = makeListing({
      marketplace: 'poshmark',
      marketplaceListingId: 'tie-posh',
      adapterRank: 1,
      visualMatch: {
        score: 0.75,
        patchScore: 0.75,
        colorScore: 0.75,
        targetId: 't1',
        targetName: 'T1',
        referenceImageId: 'r1',
        referenceImageRelativePath: 't1/a.jpg',
        matchedPhotoUrl: 'https://images.example.com/tie-posh.jpg',
        matchedPhotoIndex: 0,
      },
    });

    const sorted = sortListingsForDisplay([low, unscored, tiePosh, high, tieEbay], 'visual_match');
    expect(sorted.map((item) => item.marketplaceListingId)).toEqual([
      'high',
      'tie-ebay',
      'tie-posh',
      'low',
      'unscored',
    ]);
  });

  it('buckets visual_match_newest by rounded Match Threshold, sorts each bucket newest-first, and puts unscored last', () => {
    const makeScored = (
      id: string,
      score: number,
      listedAt: string | null,
      adapterRank = 0,
      marketplace: MarketplaceId = 'ebay',
    ): Listing =>
      makeListing({
        marketplace,
        marketplaceListingId: id,
        listedAt,
        adapterRank,
        visualMatch: {
          score,
          patchScore: score,
          colorScore: score,
          targetId: 't1',
          targetName: 'T1',
          referenceImageId: 'r1',
          referenceImageRelativePath: 't1/a.jpg',
          matchedPhotoUrl: `https://images.example.com/${id}.jpg`,
          matchedPhotoIndex: 0,
        },
      });

    // Threshold = 0.65 (65%): 0.646 rounds to 65% (>= 65%), 0.644 rounds to 64% (< 65%)
    const matchOlderHighScore = makeScored('match-older-high', 0.92, '2026-12-01T10:00:00Z');
    const matchNewerBoundary = makeScored('match-newer-boundary', 0.646, '2026-12-05T10:00:00Z');
    const matchTieTimeLow = makeScored('match-tie-low', 0.7, '2026-12-03T10:00:00Z', 0);
    const matchTieTimeHigh = makeScored('match-tie-high', 0.85, '2026-12-03T10:00:00Z', 5);
    const matchNullTime = makeScored('match-null-time', 0.8, null);

    const belowNewer = makeScored('below-newer', 0.644, '2026-12-07T10:00:00Z');
    const belowOlder = makeScored('below-older', 0.55, '2026-12-02T10:00:00Z');
    const belowNullTime = makeScored('below-null-time', 0.6, null);

    const unscoredNew = makeListing({
      marketplaceListingId: 'unscored-new',
      listedAt: '2026-12-07T12:00:00Z',
      adapterRank: 0,
    });
    const unscoredOlder = makeListing({
      marketplaceListingId: 'unscored-older',
      listedAt: '2026-12-01T00:00:00Z',
      adapterRank: 1,
    });

    const sorted = sortListingsForDisplay(
      [
        belowOlder,
        unscoredOlder,
        matchNullTime,
        belowNullTime,
        matchOlderHighScore,
        matchTieTimeLow,
        belowNewer,
        unscoredNew,
        matchNewerBoundary,
        matchTieTimeHigh,
      ],
      'visual_match_newest',
      { visualMatchThreshold: 0.65 },
    );

    expect(sorted.map((item) => item.marketplaceListingId)).toEqual([
      'match-newer-boundary',
      'match-tie-high',
      'match-tie-low',
      'match-older-high',
      'match-null-time',
      'below-newer',
      'below-older',
      'below-null-time',
      'unscored-new',
      'unscored-older',
    ]);
  });
});

const tempDirs: string[] = [];
const activeApps: AppInstance[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createReferenceDirWithTarget(): string {
  const refDir = createTempDir('ums-ref-dir-');
  const targetDir = path.join(refDir, 'polar-bears');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'front.png'), Buffer.from('fake-png-data'));
  return refDir;
}

afterEach(async () => {
  while (activeApps.length > 0) {
    const instance = activeApps.pop();
    if (instance) {
      await instance.shutdown();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
}

async function readSseEvents(response: Response): Promise<ParsedSseEvent[]> {
  const text = await response.text();
  const blocks = text.split(/\r?\n\r?\n/).filter((b) => b.trim().length > 0);
  const events: ParsedSseEvent[] = [];

  for (const block of blocks) {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }
    if (dataLines.length > 0) {
      events.push({
        event: eventName,
        data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
      });
    }
  }
  return events;
}

function createUnconfiguredAdapter(marketplace: MarketplaceId): MarketplaceAdapter {
  return {
    id: marketplace,
    translateFilters(keywords) {
      return {
        marketplace,
        status: 'exact',
        notices: [],
        nativeSearchUrl: `https://example.com/${marketplace}?q=${encodeURIComponent(keywords.trim())}`,
      };
    },
    async executeInitial() {
      return {
        runStatus: 'unconfigured',
        listings: [],
        droppedMalformedCount: 0,
        hasMore: false,
      };
    },
    async loadMore() {
      return {
        runStatus: 'empty',
        listings: [],
        droppedMalformedCount: 0,
        hasMore: false,
      };
    },
  };
}

describe('Server Visual Match SSE scoring integration', () => {
  it('scores streaming batches, Load more pages, and multi-photo Listings via sidecar', async () => {
    const dataDir = createTempDir('ums-visual-search-data-');
    const refDir = createReferenceDirWithTarget();

    const scoreCalls: VisionSidecarScoreRequest[] = [];
    const transport: VisionSidecarTransport = {
      isInstalled: () => true,
      async start(): Promise<VisionSidecarProcessHandle> {
        return {
          async health() {
            return {
              status: 'ready',
              gpuName: 'Stub GPU',
              cudaAvailable: true,
              modelsLoaded: true,
              indexImageCount: 1,
              indexTargetCount: 1,
            };
          },
          async indexReferences() {
            return {
              targets: [],
              totalImages: 1,
              indexedCount: 1,
              skippedCount: 0,
              removedCount: 0,
              elapsedMs: 5,
            };
          },
          async scoreBatch(req) {
            scoreCalls.push(req);
            const results: Record<
              string,
              {
                score: number;
                patchScore: number;
                colorScore: number;
                targetId: string;
                targetName: string;
                referenceImageId: string;
                referenceImageRelativePath: string;
                matchedPhotoUrl: string;
                matchedPhotoIndex: number;
              } | null
            > = {};

            for (const item of req.listings) {
              // Pick the highest photoIndex to simulate multi-photo max-score aggregation
              const bestPhoto = item.photos[item.photos.length - 1];
              if (!bestPhoto) {
                results[item.listingKey] = null;
                continue;
              }
              const score = item.listingKey.includes('fb-1') ? 0.89 : 0.72;
              results[item.listingKey] = {
                score,
                patchScore: score + 0.03,
                colorScore: score - 0.05,
                targetId: 'polar-bears',
                targetName: 'Polar Bears',
                referenceImageId: 'img-1',
                referenceImageRelativePath: 'polar-bears/front.png',
                matchedPhotoUrl: bestPhoto.photoUrl,
                matchedPhotoIndex: bestPhoto.photoIndex,
              };
            }
            return { results };
          },
          async stop() {},
        };
      },
    };

    const photoFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      return new Response(Buffer.from(`img-bytes:${url}`), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' },
      });
    });

    const facebookAdapter: MarketplaceAdapter = {
      id: 'facebook',
      translateFilters(keywords) {
        return {
          marketplace: 'facebook',
          status: 'exact',
          notices: [],
          nativeSearchUrl: `https://facebook.com/marketplace/search?q=${encodeURIComponent(keywords)}`,
        };
      },
      async executeInitial(params) {
        const batchListings = [
          makeListing({
            marketplace: 'facebook',
            marketplaceListingId: 'fb-1',
            hubSlug: 'seattle',
            photoUrls: [
              'https://cdn.example.com/fb-1-p0.jpg',
              'https://cdn.example.com/fb-1-p1.jpg',
            ],
            thumbnailUrl: 'https://cdn.example.com/fb-1-p0.jpg',
          }),
        ];
        params.context.onBatch?.({
          listings: batchListings,
          cityHub: 'seattle',
          hasMore: true,
        });
        return {
          runStatus: 'success',
          listings: batchListings,
          droppedMalformedCount: 0,
          hasMore: true,
          nextCursor: { page: 2 },
        };
      },
      async loadMore() {
        return {
          runStatus: 'success',
          listings: [
            makeListing({
              marketplace: 'facebook',
              marketplaceListingId: 'fb-2',
              thumbnailUrl: 'https://cdn.example.com/fb-2-thumb.jpg',
              photoUrls: undefined,
            }),
          ],
          droppedMalformedCount: 0,
          hasMore: false,
        };
      },
    };

    const instance = createApp({
      dataDir,
      visionSidecarTransport: transport,
      visualPhotoFetch: photoFetch,
      adapters: {
        ebay: createUnconfiguredAdapter('ebay'),
        poshmark: createUnconfiguredAdapter('poshmark'),
        mercari: createUnconfiguredAdapter('mercari'),
        facebook: facebookAdapter,
      },
    });
    activeApps.push(instance);

    instance.database.settings.updateSettings({
      referenceImagesDir: refDir,
      activeReferenceTargetIds: ['polar-bears'],
    });

    const searchRes = await instance.app.request('/api/searches/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        keywords: 'fleece pajamas',
        unifiedFilters: createDefaultUnifiedFilter(),
        marketplaces: ['facebook'],
        sortOrder: 'relevance',
        visualMatch: { enabled: true },
      }),
    });

    expect(searchRes.status).toBe(200);
    const events = await readSseEvents(searchRes);
    const runStarted = events.find((e) => e.event === 'run_started');
    const searchRunId = String(runStarted?.data.searchRunId);
    const initialBatch = events.find((e) => e.event === 'listings_batch');
    expect(initialBatch).toBeDefined();

    const initialListings = initialBatch?.data.listings as Listing[];
    expect(initialListings).toHaveLength(1);
    expect(initialListings[0]?.visualMatch).toMatchObject({
      score: 0.89,
      targetId: 'polar-bears',
      matchedPhotoUrl: 'https://cdn.example.com/fb-1-p1.jpg',
      matchedPhotoIndex: 1,
    });

    expect(scoreCalls).toHaveLength(1);
    expect(scoreCalls[0]?.activeTargetIds).toEqual(['polar-bears']);
    expect(scoreCalls[0]?.listings[0]?.photos).toHaveLength(2);

    // Load more should also score incoming Listings (falling back to thumbnailUrl)
    const loadMoreRes = await instance.app.request(`/api/searches/${searchRunId}/load-more`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marketplace: 'facebook' }),
    });
    expect(loadMoreRes.status).toBe(200);
    const loadMoreEvents = await readSseEvents(loadMoreRes);
    const loadMoreBatch = loadMoreEvents.find((e) => e.event === 'listings_batch');
    const loadMoreListings = loadMoreBatch?.data.listings as Listing[];
    expect(loadMoreListings).toHaveLength(1);
    expect(loadMoreListings[0]?.visualMatch).toMatchObject({
      score: 0.72,
      matchedPhotoUrl: 'https://cdn.example.com/fb-2-thumb.jpg',
      matchedPhotoIndex: 0,
    });
  });

  it('fails soft per Listing when photo download fails without aborting the batch', async () => {
    const dataDir = createTempDir('ums-visual-photo-fail-');
    const refDir = createReferenceDirWithTarget();

    const transport: VisionSidecarTransport = {
      isInstalled: () => true,
      async start(): Promise<VisionSidecarProcessHandle> {
        return {
          async health() {
            return { status: 'ready' };
          },
          async indexReferences() {
            return {
              targets: [],
              totalImages: 1,
              indexedCount: 1,
              skippedCount: 0,
              removedCount: 0,
              elapsedMs: 1,
            };
          },
          async scoreBatch(req) {
            const results: Record<
              string,
              null | {
                score: number;
                patchScore: number;
                colorScore: number;
                targetId: string;
                targetName: string;
                referenceImageId: string;
                referenceImageRelativePath: string;
                matchedPhotoUrl: string;
                matchedPhotoIndex: number;
              }
            > = {};
            for (const item of req.listings) {
              const photo = item.photos[0];
              results[item.listingKey] = photo
                ? {
                    score: 0.81,
                    patchScore: 0.83,
                    colorScore: 0.75,
                    targetId: 'polar-bears',
                    targetName: 'Polar Bears',
                    referenceImageId: 'img-1',
                    referenceImageRelativePath: 'polar-bears/front.png',
                    matchedPhotoUrl: photo.photoUrl,
                    matchedPhotoIndex: photo.photoIndex,
                  }
                : null;
            }
            return { results };
          },
          async stop() {},
        };
      },
    };

    const photoFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('expired')) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(Buffer.from('ok-jpeg'), { status: 200 });
    });

    const ebayAdapter: MarketplaceAdapter = {
      id: 'ebay',
      translateFilters: (keywords) => ({
        marketplace: 'ebay',
        status: 'exact',
        notices: [],
        nativeSearchUrl: `https://ebay.com/sch?q=${encodeURIComponent(keywords)}`,
      }),
      async executeInitial() {
        return {
          runStatus: 'success',
          listings: [
            makeListing({
              marketplace: 'ebay',
              marketplaceListingId: 'expired-item',
              photoUrls: ['https://cdn.example.com/expired.jpg'],
              thumbnailUrl: 'https://cdn.example.com/expired.jpg',
            }),
            makeListing({
              marketplace: 'ebay',
              marketplaceListingId: 'valid-item',
              photoUrls: ['https://cdn.example.com/valid.jpg'],
              thumbnailUrl: 'https://cdn.example.com/valid.jpg',
            }),
          ],
          droppedMalformedCount: 0,
          hasMore: false,
        };
      },
      async loadMore() {
        return { runStatus: 'empty', listings: [], droppedMalformedCount: 0, hasMore: false };
      },
    };

    const instance = createApp({
      dataDir,
      visionSidecarTransport: transport,
      visualPhotoFetch: photoFetch,
      adapters: {
        ebay: ebayAdapter,
        poshmark: createUnconfiguredAdapter('poshmark'),
        mercari: createUnconfiguredAdapter('mercari'),
        facebook: createUnconfiguredAdapter('facebook'),
      },
    });
    activeApps.push(instance);
    instance.database.settings.updateSettings({ referenceImagesDir: refDir });

    const res = await instance.app.request('/api/searches/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        keywords: 'fleece',
        unifiedFilters: createDefaultUnifiedFilter(),
        marketplaces: ['ebay'],
        sortOrder: 'relevance',
        visualMatch: { enabled: true },
      }),
    });

    const events = await readSseEvents(res);
    const batch = events.find((e) => e.event === 'listings_batch');
    const listings = batch?.data.listings as Listing[];
    expect(listings).toHaveLength(2);
    expect(
      listings.find((l) => l.marketplaceListingId === 'expired-item')?.visualMatch,
    ).toBeUndefined();
    expect(listings.find((l) => l.marketplaceListingId === 'valid-item')?.visualMatch?.score).toBe(
      0.81,
    );
  });

  it('degrades softly with visualStatus notice when sidecar is not_installed or fails', async () => {
    const dataDir = createTempDir('ums-visual-sidecar-down-');
    const refDir = createReferenceDirWithTarget();

    const notInstalledTransport: VisionSidecarTransport = {
      isInstalled: () => false,
      async start() {
        throw new Error('Should not start when not installed');
      },
    };

    const ebayAdapter: MarketplaceAdapter = {
      id: 'ebay',
      translateFilters: (keywords) => ({
        marketplace: 'ebay',
        status: 'exact',
        notices: [],
        nativeSearchUrl: `https://ebay.com/sch?q=${encodeURIComponent(keywords)}`,
      }),
      async executeInitial() {
        return {
          runStatus: 'success',
          listings: [
            makeListing({
              marketplace: 'ebay',
              marketplaceListingId: 'ebay-1',
              photoUrls: ['https://cdn.example.com/ebay-1.jpg'],
            }),
          ],
          droppedMalformedCount: 0,
          hasMore: false,
        };
      },
      async loadMore() {
        return { runStatus: 'empty', listings: [], droppedMalformedCount: 0, hasMore: false };
      },
    };

    const photoFetch = vi.fn(async () => new Response(Buffer.from('ok'), { status: 200 }));

    const instance = createApp({
      dataDir,
      visionSidecarTransport: notInstalledTransport,
      visualPhotoFetch: photoFetch,
      adapters: {
        ebay: ebayAdapter,
        poshmark: createUnconfiguredAdapter('poshmark'),
        mercari: createUnconfiguredAdapter('mercari'),
        facebook: createUnconfiguredAdapter('facebook'),
      },
    });
    activeApps.push(instance);
    instance.database.settings.updateSettings({ referenceImagesDir: refDir });

    const res = await instance.app.request('/api/searches/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        keywords: 'fleece',
        unifiedFilters: createDefaultUnifiedFilter(),
        marketplaces: ['ebay'],
        sortOrder: 'relevance',
        visualMatch: { enabled: true },
      }),
    });

    const events = await readSseEvents(res);
    const batch = events.find((e) => e.event === 'listings_batch');
    const listings = batch?.data.listings as Listing[];
    expect(listings).toHaveLength(1);
    expect(listings[0]?.visualMatch).toBeUndefined();

    const runComplete = events.find((e) => e.event === 'run_complete');
    expect(runComplete?.data.visualStatus).toMatchObject({
      status: 'not_installed',
    });
    expect(photoFetch).not.toHaveBeenCalled();
  });

  it('bypasses photo downloads and sidecar calls when visualMatch is disabled or omitted', async () => {
    const dataDir = createTempDir('ums-visual-bypass-');
    const startSpy = vi.fn(async () => {
      throw new Error('Should not start sidecar');
    });
    const transport: VisionSidecarTransport = {
      isInstalled: () => true,
      start: startSpy,
    };
    const photoFetch = vi.fn(async () => new Response(Buffer.from('ok'), { status: 200 }));

    const ebayAdapter: MarketplaceAdapter = {
      id: 'ebay',
      translateFilters: (keywords) => ({
        marketplace: 'ebay',
        status: 'exact',
        notices: [],
        nativeSearchUrl: `https://ebay.com/sch?q=${encodeURIComponent(keywords)}`,
      }),
      async executeInitial() {
        return {
          runStatus: 'success',
          listings: [
            makeListing({
              marketplace: 'ebay',
              marketplaceListingId: 'plain-1',
              photoUrls: ['https://cdn.example.com/plain-1.jpg'],
            }),
          ],
          droppedMalformedCount: 0,
          hasMore: false,
        };
      },
      async loadMore() {
        return { runStatus: 'empty', listings: [], droppedMalformedCount: 0, hasMore: false };
      },
    };

    const instance = createApp({
      dataDir,
      visionSidecarTransport: transport,
      visualPhotoFetch: photoFetch,
      adapters: {
        ebay: ebayAdapter,
        poshmark: createUnconfiguredAdapter('poshmark'),
        mercari: createUnconfiguredAdapter('mercari'),
        facebook: createUnconfiguredAdapter('facebook'),
      },
    });
    activeApps.push(instance);

    const res = await instance.app.request('/api/searches/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        keywords: 'fleece',
        unifiedFilters: createDefaultUnifiedFilter(),
        marketplaces: ['ebay'],
        sortOrder: 'relevance',
      }),
    });

    const events = await readSseEvents(res);
    const batch = events.find((e) => e.event === 'listings_batch');
    expect(batch?.data.listings as Listing[]).toHaveLength(1);
    expect(photoFetch).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('forwards localScore and localMatcher from sidecar /score onto VisualMatch while omitting localMatchCount', async () => {
    const dataDir = createTempDir('ums-visual-stage2-forward-');
    const refDir = createReferenceDirWithTarget();

    const transport: VisionSidecarTransport = {
      isInstalled: () => true,
      async start(): Promise<VisionSidecarProcessHandle> {
        return {
          async health() {
            return { status: 'ready' };
          },
          async indexReferences() {
            return {
              targets: [],
              totalImages: 1,
              indexedCount: 1,
              skippedCount: 0,
              removedCount: 0,
              elapsedMs: 1,
            };
          },
          async scoreBatch(req) {
            const results: Record<string, VisionSidecarScoreMatch | null> = {};
            for (const item of req.listings) {
              const photo = item.photos[0]!;
              const isMatched = item.listingKey.endsWith('matched');
              results[item.listingKey] = {
                score: isMatched ? 0.86 : 0.45,
                patchScore: isMatched ? 0.88 : 0.48,
                colorScore: isMatched ? 0.78 : 0.39,
                localScore: isMatched ? 0.84 : null,
                localMatcher: 'ALIKED+LightGlue',
                localMatchCount: isMatched ? 37 : null,
                targetId: 'polar-bears',
                targetName: 'Polar Bears',
                referenceImageId: 'img-1',
                referenceImageRelativePath: 'polar-bears/front.png',
                matchedPhotoUrl: photo.photoUrl,
                matchedPhotoIndex: 0,
              };
            }
            return { results };
          },
          async stop() {},
        };
      },
    };

    const ebayAdapter: MarketplaceAdapter = {
      id: 'ebay',
      translateFilters: (keywords) => ({
        marketplace: 'ebay',
        status: 'exact',
        notices: [],
        nativeSearchUrl: `https://ebay.com/sch?q=${encodeURIComponent(keywords)}`,
      }),
      async executeInitial() {
        return {
          runStatus: 'success',
          listings: [
            makeListing({
              marketplace: 'ebay',
              marketplaceListingId: 'matched',
              photoUrls: ['https://cdn.example.com/matched.jpg'],
            }),
            makeListing({
              marketplace: 'ebay',
              marketplaceListingId: 'skipped',
              photoUrls: ['https://cdn.example.com/skipped.jpg'],
            }),
          ],
          droppedMalformedCount: 0,
          hasMore: false,
        };
      },
      async loadMore() {
        return { runStatus: 'empty', listings: [], droppedMalformedCount: 0, hasMore: false };
      },
    };

    const instance = createApp({
      dataDir,
      visionSidecarTransport: transport,
      visualPhotoFetch: async () => new Response(Buffer.from('ok-jpeg'), { status: 200 }),
      adapters: {
        ebay: ebayAdapter,
        poshmark: createUnconfiguredAdapter('poshmark'),
        mercari: createUnconfiguredAdapter('mercari'),
        facebook: createUnconfiguredAdapter('facebook'),
      },
    });
    activeApps.push(instance);
    instance.database.settings.updateSettings({ referenceImagesDir: refDir });

    const res = await instance.app.request('/api/searches/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        keywords: 'fleece',
        unifiedFilters: createDefaultUnifiedFilter(),
        marketplaces: ['ebay'],
        sortOrder: 'relevance',
        visualMatch: { enabled: true },
      }),
    });

    const events = await readSseEvents(res);
    const batch = events.find((e) => e.event === 'listings_batch');
    const listings = batch?.data.listings as Listing[];
    const matched = listings.find((l) => l.marketplaceListingId === 'matched');
    const skipped = listings.find((l) => l.marketplaceListingId === 'skipped');

    expect(matched?.visualMatch).toMatchObject({
      score: 0.86,
      localScore: 0.84,
      localMatcher: 'ALIKED+LightGlue',
    });
    expect('localMatchCount' in (matched?.visualMatch ?? {})).toBe(false);

    expect(skipped?.visualMatch).toMatchObject({
      score: 0.45,
      localScore: null,
      localMatcher: 'ALIKED+LightGlue',
    });
    expect('localMatchCount' in (skipped?.visualMatch ?? {})).toBe(false);
  });
});
