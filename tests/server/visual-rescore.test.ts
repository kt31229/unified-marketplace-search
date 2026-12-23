import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MarketplaceAdapter } from '../../src/server/adapters/types.ts';
import { type AppInstance, createApp } from '../../src/server/app.ts';
import type {
  VisionSidecarEmbedding,
  VisionSidecarProcessHandle,
  VisionSidecarScoreMatch,
  VisionSidecarScoreRequest,
  VisionSidecarTransport,
} from '../../src/server/vision-sidecar-manager.ts';
import { VisualEmbeddingCache } from '../../src/server/visual-embedding-cache.ts';
import { VisualScorer } from '../../src/server/visual-scorer.ts';
import {
  createDefaultAppSettings,
  createDefaultUnifiedFilter,
  type Listing,
  type MarketplaceId,
} from '../../src/shared/index.ts';

const tempDirs: string[] = [];
const activeApps: AppInstance[] = [];

afterEach(async () => {
  while (activeApps.length > 0) {
    const instance = activeApps.pop();
    if (instance) {
      await instance.shutdown();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempReferenceDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ums-rescore-'));
  tempDirs.push(dir);
  const targetDir = path.join(dir, 't1');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'ref.png'), Buffer.from([137, 80, 78, 71]));
  return dir;
}

function makeEmbedding(seed: number): VisionSidecarEmbedding {
  return {
    patchFeatures: [[seed, seed + 0.1]],
    labHist: [seed, 0.5, 0.5],
  };
}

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

describe('VisualEmbeddingCache', () => {
  it('enforces maxEntries LRU bounds and refreshes recency on get()', () => {
    const cache = new VisualEmbeddingCache(2);
    const embA = makeEmbedding(1);
    const embB = makeEmbedding(2);
    const embC = makeEmbedding(3);

    cache.set('https://img/a.jpg', embA);
    cache.set('https://img/b.jpg', embB);
    expect(cache.size).toBe(2);

    // Touch 'a' so 'b' becomes least-recently-used
    expect(cache.get('https://img/a.jpg')).toEqual(embA);

    cache.set('https://img/c.jpg', embC);
    expect(cache.size).toBe(2);
    expect(cache.has('https://img/a.jpg')).toBe(true);
    expect(cache.has('https://img/b.jpg')).toBe(false);
    expect(cache.has('https://img/c.jpg')).toBe(true);
  });

  it('preserves stage2PayloadBase64 (string and null) across get/set and evicts with LRU bounds', () => {
    const cache = new VisualEmbeddingCache(2);
    const embWithStage2: VisionSidecarEmbedding = {
      ...makeEmbedding(1),
      stage2PayloadBase64: 'c3RhZ2UyLXBheWxvYWQ=',
    };
    const embSkippedStage2: VisionSidecarEmbedding = {
      ...makeEmbedding(2),
      stage2PayloadBase64: null,
    };

    cache.set('https://img/s1.jpg', embWithStage2);
    cache.set('https://img/s2.jpg', embSkippedStage2);
    expect(cache.get('https://img/s1.jpg')?.stage2PayloadBase64).toBe('c3RhZ2UyLXBheWxvYWQ=');
    expect(cache.get('https://img/s2.jpg')?.stage2PayloadBase64).toBeNull();

    cache.set('https://img/s3.jpg', makeEmbedding(3));
    expect(cache.has('https://img/s1.jpg')).toBe(false);
    expect(cache.get('https://img/s2.jpg')?.stage2PayloadBase64).toBeNull();
  });
});

describe('VisualScorer session embedding cache integration', () => {
  it('fetches and caches uncached photos on first scoreBatch, then reuses cached embeddings without re-fetching', async () => {
    const photoFetch = vi.fn(
      async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    );
    const readyStatus = {
      status: 'ready' as const,
      gpuName: 'RTX 5070 Ti',
      cudaAvailable: true,
      modelsLoaded: true,
      idleTimeoutMinutes: 15,
      indexImageCount: 1,
      indexTargetCount: 1,
      pipelineVersion: '1.0',
      errorMessage: null,
    };
    const scoreBatchMock = vi.fn(async (req: VisionSidecarScoreRequest) => {
      const embeddings: Record<string, VisionSidecarEmbedding> = {};
      for (const listing of req.listings) {
        for (const photo of listing.photos) {
          if (photo.imageBase64) {
            embeddings[photo.photoUrl] = makeEmbedding(0.8);
          }
        }
      }
      return {
        ok: true,
        status: readyStatus,
        response: {
          results: {
            'ebay:item-1': {
              score: 0.85,
              patchScore: 0.9,
              colorScore: 0.75,
              targetId: 't1',
              targetName: 'Target 1',
              referenceImageId: 'img-1',
              referenceImageRelativePath: 't1/ref.jpg',
              matchedPhotoUrl: 'https://images.example.com/item-1.jpg',
              matchedPhotoIndex: 0,
            },
          },
          embeddings,
        },
      };
    });

    const referenceImagesDir = createTempReferenceDir();
    const scorer = new VisualScorer({
      visionSidecarManager: {
        isInstalled: () => true,
        getStatus: async () => readyStatus,
        scoreBatch: scoreBatchMock,
      },
      getSettings: () => ({
        ...createDefaultAppSettings(),
        referenceImagesDir,
      }),
      photoFetch,
    });

    const listing = makeListing({ marketplaceListingId: 'item-1' });
    const first = await scorer.scoreBatch({ listings: [listing] });
    expect(first.cacheHits).toBe(0);
    expect(first.cacheMisses).toBe(1);
    expect(photoFetch).toHaveBeenCalledTimes(1);
    expect(scoreBatchMock.mock.calls[0]?.[0].returnEmbeddings).toBe(true);
    expect(scoreBatchMock.mock.calls[0]?.[0].listings[0]?.photos[0]?.imageBase64).toBeDefined();

    // Second call with same photoUrl should hit cache and send embedding instead of imageBase64
    const second = await scorer.scoreBatch({ listings: [listing] });
    expect(second.cacheHits).toBe(1);
    expect(second.cacheMisses).toBe(0);
    expect(photoFetch).toHaveBeenCalledTimes(1);
    expect(scoreBatchMock.mock.calls[1]?.[0].listings[0]?.photos[0]?.embedding).toEqual(
      makeEmbedding(0.8),
    );
    expect(scoreBatchMock.mock.calls[1]?.[0].listings[0]?.photos[0]?.imageBase64).toBeUndefined();
  });
});

describe('POST /api/searches/:runId/rescore', () => {
  it('re-scores retained initial + load-more Listings without re-querying Marketplaces and reuses cached embeddings', async () => {
    const dataDir = createTempDir('ums-rescore-app-data-');
    const refDir = createTempReferenceDir();
    fs.mkdirSync(path.join(refDir, 't2'), { recursive: true });
    fs.writeFileSync(path.join(refDir, 't2', 'ref2.png'), Buffer.from([137, 80, 78, 71]));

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
              indexImageCount: 2,
              indexTargetCount: 2,
            };
          },
          async indexReferences() {
            return {
              targets: [],
              totalImages: 2,
              indexedCount: 2,
              skippedCount: 0,
              removedCount: 0,
              elapsedMs: 1,
            };
          },
          async scoreBatch(req) {
            scoreCalls.push(req);
            const activeTargetId = req.activeTargetIds?.[0] ?? 't1';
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
              }
            > = {};
            const embeddings: Record<string, VisionSidecarEmbedding> = {};
            for (const listing of req.listings) {
              const photo = listing.photos[0];
              if (!photo) continue;
              if (photo.imageBase64) {
                embeddings[photo.photoUrl] = makeEmbedding(0.5);
              }
              const isSecond = listing.listingKey.endsWith('2');
              results[listing.listingKey] = {
                score: activeTargetId === 't2' ? (isSecond ? 0.92 : 0.41) : isSecond ? 0.35 : 0.88,
                patchScore: 0.85,
                colorScore: 0.75,
                targetId: activeTargetId,
                targetName: activeTargetId === 't2' ? 'Target 2' : 'Target 1',
                referenceImageId: 'img-1',
                referenceImageRelativePath: `${activeTargetId}/ref.png`,
                matchedPhotoUrl: photo.photoUrl,
                matchedPhotoIndex: 0,
              };
            }
            return { results, embeddings };
          },
          async stop() {},
        };
      },
    };

    const executeInitial = vi.fn(async () => ({
      runStatus: 'success' as const,
      listings: [makeListing({ marketplaceListingId: '1' })],
      droppedMalformedCount: 0,
      hasMore: true,
      nextCursor: 'page-2',
    }));
    const loadMore = vi.fn(async () => ({
      runStatus: 'success' as const,
      listings: [makeListing({ marketplaceListingId: '2' })],
      droppedMalformedCount: 0,
      hasMore: false,
    }));

    const ebayAdapter: MarketplaceAdapter = {
      id: 'ebay',
      translateFilters: () => ({
        marketplace: 'ebay',
        status: 'exact',
        notices: [],
        nativeSearchUrl: 'https://ebay.com',
      }),
      executeInitial,
      loadMore,
    };

    const makeEmptyAdapter = (mp: MarketplaceId): MarketplaceAdapter => ({
      id: mp,
      translateFilters: () => ({
        marketplace: mp,
        status: 'exact',
        notices: [],
        nativeSearchUrl: `https://${mp}.com`,
      }),
      executeInitial: async () => ({
        runStatus: 'unconfigured',
        listings: [],
        droppedMalformedCount: 0,
        hasMore: false,
      }),
      loadMore: async () => ({
        runStatus: 'empty',
        listings: [],
        droppedMalformedCount: 0,
        hasMore: false,
      }),
    });

    const visualPhotoFetch = vi.fn(
      async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    );

    const app = createApp({
      dataDir,
      visionSidecarTransport: transport,
      visualPhotoFetch,
      adapters: {
        ebay: ebayAdapter,
        poshmark: makeEmptyAdapter('poshmark'),
        mercari: makeEmptyAdapter('mercari'),
        facebook: makeEmptyAdapter('facebook'),
      },
    });
    activeApps.push(app);

    await app.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { referenceImagesDir: refDir } }),
    });

    // 1. Plain search (Visual Match initially off) + Load more
    const searchRes = await app.app.request('/api/searches/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        keywords: 'pajamas',
        unifiedFilters: createDefaultUnifiedFilter(createDefaultAppSettings()),
        sortOrder: 'relevance',
        marketplaces: ['ebay'],
      }),
    });
    expect(searchRes.status).toBe(200);
    const sseText = await searchRes.text();
    const runIdMatch = sseText.match(/"searchRunId":"([^"]+)"/);
    const runId = runIdMatch?.[1];
    expect(runId).toBeTruthy();

    const loadMoreRes = await app.app.request(`/api/searches/${runId}/load-more`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marketplace: 'ebay' }),
    });
    expect(loadMoreRes.status).toBe(200);
    await loadMoreRes.text();

    expect(executeInitial).toHaveBeenCalledTimes(1);
    expect(loadMore).toHaveBeenCalledTimes(1);
    expect(visualPhotoFetch).toHaveBeenCalledTimes(0);

    // 2. First on-demand re-score: downloads 2 uncached photos, zero Marketplace re-queries
    const rescore1 = await app.app.request(`/api/searches/${runId}/rescore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ referenceTargetIds: ['t1'] }),
    });
    expect(rescore1.status).toBe(200);
    const body1 = (await rescore1.json()) as {
      searchRunId: string;
      listings: Listing[];
      cacheHits: number;
      cacheMisses: number;
    };
    expect(body1.searchRunId).toBe(runId);
    expect(body1.listings).toHaveLength(2);
    expect(body1.cacheHits).toBe(0);
    expect(body1.cacheMisses).toBe(2);
    expect(body1.listings[0]?.visualMatch?.targetId).toBe('t1');
    expect(executeInitial).toHaveBeenCalledTimes(1);
    expect(loadMore).toHaveBeenCalledTimes(1);
    expect(visualPhotoFetch).toHaveBeenCalledTimes(2);

    // 3. Second on-demand re-score against t2: 2 cache hits, 0 misses, 0 photo fetches, 0 Marketplace queries
    const rescore2 = await app.app.request(`/api/searches/${runId}/rescore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ referenceTargetIds: ['t2'] }),
    });
    expect(rescore2.status).toBe(200);
    const body2 = (await rescore2.json()) as {
      searchRunId: string;
      listings: Listing[];
      cacheHits: number;
      cacheMisses: number;
    };
    expect(body2.cacheHits).toBe(2);
    expect(body2.cacheMisses).toBe(0);
    expect(body2.listings[1]?.visualMatch?.targetId).toBe('t2');
    expect(body2.listings[1]?.visualMatch?.score).toBe(0.92);
    expect(visualPhotoFetch).toHaveBeenCalledTimes(2);
    expect(executeInitial).toHaveBeenCalledTimes(1);
    expect(loadMore).toHaveBeenCalledTimes(1);

    // 4. Re-score with 0 active targets strips stale visualMatch from retained Listings
    const rescoreEmpty = await app.app.request(`/api/searches/${runId}/rescore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ referenceTargetIds: [] }),
    });
    expect(rescoreEmpty.status).toBe(200);
    const emptyBody = (await rescoreEmpty.json()) as {
      listings: Listing[];
      visualStatus?: { status: string };
    };
    expect(emptyBody.visualStatus?.status).toBe('no_targets');
    expect(emptyBody.listings.every((l) => l.visualMatch === undefined)).toBe(true);

    // 5. Unknown runId returns 404
    const missing = await app.app.request('/api/searches/missing-run/rescore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(missing.status).toBe(404);
  });

  it('replays cached stage2PayloadBase64 across sidecar idle-unload without re-downloading photos or persisting Listing data to disk', async () => {
    const dataDir = createTempDir('ums-stage2-idle-unload-');
    const refDir = createTempReferenceDir();
    fs.mkdirSync(path.join(refDir, 't2'), { recursive: true });
    fs.writeFileSync(path.join(refDir, 't2', 'ref2.png'), Buffer.from([137, 80, 78, 71]));

    let startCount = 0;
    const scoreCalls: VisionSidecarScoreRequest[] = [];
    const transport: VisionSidecarTransport = {
      isInstalled: () => true,
      async start(): Promise<VisionSidecarProcessHandle> {
        startCount += 1;
        return {
          async health() {
            return {
              status: 'ready',
              gpuName: 'Stub GPU',
              cudaAvailable: true,
              modelsLoaded: true,
              indexImageCount: 2,
              indexTargetCount: 2,
            };
          },
          async indexReferences() {
            return {
              targets: [],
              totalImages: 2,
              indexedCount: 2,
              skippedCount: 0,
              removedCount: 0,
              elapsedMs: 1,
            };
          },
          async scoreBatch(req) {
            scoreCalls.push(req);
            const activeTargetId = req.activeTargetIds?.[0] ?? 't1';
            const results: Record<string, VisionSidecarScoreMatch | null> = {};
            const embeddings: Record<string, VisionSidecarEmbedding> = {};
            for (const listing of req.listings) {
              const photo = listing.photos[0];
              if (!photo) continue;
              if (photo.imageBase64) {
                embeddings[photo.photoUrl] = {
                  ...makeEmbedding(0.5),
                  stage2PayloadBase64: 'c3RhZ2UyLXBheWxvYWQ=',
                };
              }
              results[listing.listingKey] = {
                score: activeTargetId === 't2' ? 0.91 : 0.84,
                patchScore: 0.88,
                colorScore: 0.76,
                localScore: activeTargetId === 't2' ? 0.89 : 0.84,
                localMatcher: 'ALIKED+LightGlue',
                localMatchCount: 29,
                targetId: activeTargetId,
                targetName: activeTargetId === 't2' ? 'Target 2' : 'Target 1',
                referenceImageId: 'img-1',
                referenceImageRelativePath: `${activeTargetId}/ref.png`,
                matchedPhotoUrl: photo.photoUrl,
                matchedPhotoIndex: 0,
              };
            }
            return { results, embeddings };
          },
          async stop() {},
        };
      },
    };

    const ebayAdapter: MarketplaceAdapter = {
      id: 'ebay',
      translateFilters: () => ({
        marketplace: 'ebay',
        status: 'exact',
        notices: [],
        nativeSearchUrl: 'https://ebay.com',
      }),
      executeInitial: async () => ({
        runStatus: 'success',
        listings: [makeListing({ marketplaceListingId: '1' })],
        droppedMalformedCount: 0,
        hasMore: false,
      }),
      loadMore: async () => ({
        runStatus: 'empty',
        listings: [],
        droppedMalformedCount: 0,
        hasMore: false,
      }),
    };

    const makeEmptyAdapter = (mp: MarketplaceId): MarketplaceAdapter => ({
      id: mp,
      translateFilters: () => ({
        marketplace: mp,
        status: 'exact',
        notices: [],
        nativeSearchUrl: `https://${mp}.com`,
      }),
      executeInitial: async () => ({
        runStatus: 'unconfigured',
        listings: [],
        droppedMalformedCount: 0,
        hasMore: false,
      }),
      loadMore: async () => ({
        runStatus: 'empty',
        listings: [],
        droppedMalformedCount: 0,
        hasMore: false,
      }),
    });

    const visualPhotoFetch = vi.fn(
      async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    );

    const app = createApp({
      dataDir,
      visionSidecarTransport: transport,
      visualPhotoFetch,
      adapters: {
        ebay: ebayAdapter,
        poshmark: makeEmptyAdapter('poshmark'),
        mercari: makeEmptyAdapter('mercari'),
        facebook: makeEmptyAdapter('facebook'),
      },
    });
    activeApps.push(app);

    await app.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { referenceImagesDir: refDir } }),
    });

    const searchRes = await app.app.request('/api/searches/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        keywords: 'pajamas',
        unifiedFilters: createDefaultUnifiedFilter(createDefaultAppSettings()),
        sortOrder: 'relevance',
        marketplaces: ['ebay'],
      }),
    });
    const sseText = await searchRes.text();
    const runId = sseText.match(/"searchRunId":"([^"]+)"/)?.[1];
    expect(runId).toBeTruthy();

    // First rescore downloads photo once and caches Stage 1 + Stage 2 payload in memory
    const rescore1 = await app.app.request(`/api/searches/${runId}/rescore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ referenceTargetIds: ['t1'] }),
    });
    expect(rescore1.status).toBe(200);
    const body1 = (await rescore1.json()) as {
      listings: Listing[];
      cacheHits: number;
      cacheMisses: number;
    };
    expect(startCount).toBe(1);
    expect(visualPhotoFetch).toHaveBeenCalledTimes(1);
    expect(body1.cacheHits).toBe(0);
    expect(body1.cacheMisses).toBe(1);
    expect(body1.listings[0]?.visualMatch).toMatchObject({
      score: 0.84,
      localScore: 0.84,
      localMatcher: 'ALIKED+LightGlue',
    });
    expect('localMatchCount' in (body1.listings[0]?.visualMatch ?? {})).toBe(false);

    // Simulate sidecar idle-unload
    await app.visionSidecarManager.stop();

    // Second rescore against t2 restarts sidecar, replays stage2PayloadBase64, and does 0 photo fetches
    const rescore2 = await app.app.request(`/api/searches/${runId}/rescore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ referenceTargetIds: ['t2'] }),
    });
    expect(rescore2.status).toBe(200);
    const body2 = (await rescore2.json()) as {
      listings: Listing[];
      cacheHits: number;
      cacheMisses: number;
    };
    expect(startCount).toBe(2);
    expect(visualPhotoFetch).toHaveBeenCalledTimes(1);
    expect(body2.cacheHits).toBe(1);
    expect(body2.cacheMisses).toBe(0);
    expect(body2.listings[0]?.visualMatch).toMatchObject({
      score: 0.91,
      localScore: 0.89,
      localMatcher: 'ALIKED+LightGlue',
      targetId: 't2',
    });

    const secondScorePhoto = scoreCalls[1]?.listings[0]?.photos[0];
    expect(secondScorePhoto?.imageBase64).toBeUndefined();
    expect(secondScorePhoto?.embedding?.stage2PayloadBase64).toBe('c3RhZ2UyLXBheWxvYWQ=');

    // No ephemeral Listing embedding/payload files written to dataDir
    const dataFiles = fs.readdirSync(dataDir);
    expect(dataFiles.some((name) => name.endsWith('.npz') || name.includes('embedding'))).toBe(
      false,
    );
  });

  it('clears existing visualMatch on rescore when sidecar fails', async () => {
    const referenceImagesDir = createTempReferenceDir();
    let shouldFail = false;

    const scorer = new VisualScorer({
      visionSidecarManager: {
        isInstalled: () => true,
        getStatus: async () => ({
          status: 'ready',
          gpuName: null,
          cudaAvailable: false,
          modelsLoaded: true,
          idleTimeoutMinutes: 15,
          indexImageCount: 1,
          indexTargetCount: 1,
          pipelineVersion: '1.0',
          errorMessage: null,
        }),
        scoreBatch: async () => {
          if (shouldFail) {
            return {
              ok: false,
              status: {
                status: 'error',
                gpuName: null,
                cudaAvailable: false,
                modelsLoaded: false,
                idleTimeoutMinutes: 15,
                indexImageCount: 1,
                indexTargetCount: 1,
                pipelineVersion: '1.0',
                errorMessage: 'Sidecar crashed',
              },
              response: null,
            };
          }
          return {
            ok: true,
            status: {
              status: 'ready',
              gpuName: null,
              cudaAvailable: false,
              modelsLoaded: true,
              idleTimeoutMinutes: 15,
              indexImageCount: 1,
              indexTargetCount: 1,
              pipelineVersion: '1.0',
              errorMessage: null,
            },
            response: {
              results: {
                'ebay:item-1': {
                  score: 0.88,
                  patchScore: 0.9,
                  colorScore: 0.8,
                  targetId: 't1',
                  targetName: 't1',
                  referenceImageId: 't1/ref.png',
                  referenceImageRelativePath: 't1/ref.png',
                  matchedPhotoUrl: 'https://images.example.com/item-1.jpg',
                  matchedPhotoIndex: 0,
                },
              },
            },
          };
        },
      },
      getSettings: () => ({
        ...createDefaultAppSettings(),
        referenceImagesDir,
      }),
      photoFetch: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    });

    const first = await scorer.scoreBatch({
      listings: [makeListing({ marketplaceListingId: 'item-1' })],
      referenceTargetIds: ['t1'],
    });
    expect(first.listings[0]?.visualMatch?.score).toBe(0.88);

    shouldFail = true;
    const second = await scorer.scoreBatch({
      listings: first.listings,
      referenceTargetIds: ['t1'],
      clearExistingOnSkip: true,
    });
    expect(second.visualStatus?.status).toBe('error');
    expect(second.listings[0]?.visualMatch).toBeUndefined();
  });

  it('syncs run.visualMatch on load-more and retry when visualMatchEnabled is passed', async () => {
    const dataDir = createTempDir('ums-loadmore-sync-');
    const refDir = createTempReferenceDir();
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
              elapsedMs: 1,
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
              }
            > = {};
            for (const listing of req.listings) {
              const photo = listing.photos[0];
              if (!photo) continue;
              results[listing.listingKey] = {
                score: 0.85,
                patchScore: 0.85,
                colorScore: 0.85,
                targetId: 't1',
                targetName: 't1',
                referenceImageId: 'img-1',
                referenceImageRelativePath: 't1/ref.png',
                matchedPhotoUrl: photo.photoUrl,
                matchedPhotoIndex: 0,
              };
            }
            return { results, embeddings: {} };
          },
          async stop() {},
        };
      },
    };

    const ebayAdapter: MarketplaceAdapter = {
      id: 'ebay',
      translateFilters: () => ({
        marketplace: 'ebay',
        status: 'exact',
        notices: [],
        nativeSearchUrl: 'https://ebay.com',
      }),
      executeInitial: async () => ({
        runStatus: 'success',
        listings: [makeListing({ marketplaceListingId: '1' })],
        droppedMalformedCount: 0,
        hasMore: true,
        nextCursor: 'p2',
      }),
      loadMore: async () => ({
        runStatus: 'success',
        listings: [makeListing({ marketplaceListingId: '2' })],
        droppedMalformedCount: 0,
        hasMore: false,
      }),
    };

    const makeEmptyAdapter = (mp: MarketplaceId): MarketplaceAdapter => ({
      id: mp,
      translateFilters: () => ({
        marketplace: mp,
        status: 'exact',
        notices: [],
        nativeSearchUrl: `https://${mp}.com`,
      }),
      executeInitial: async () => ({
        runStatus: 'unconfigured',
        listings: [],
        droppedMalformedCount: 0,
        hasMore: false,
      }),
      loadMore: async () => ({
        runStatus: 'empty',
        listings: [],
        droppedMalformedCount: 0,
        hasMore: false,
      }),
    });

    const app = createApp({
      dataDir,
      visionSidecarTransport: transport,
      visualPhotoFetch: async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
      adapters: {
        ebay: ebayAdapter,
        poshmark: makeEmptyAdapter('poshmark'),
        mercari: makeEmptyAdapter('mercari'),
        facebook: makeEmptyAdapter('facebook'),
      },
    });
    activeApps.push(app);

    await app.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { referenceImagesDir: refDir } }),
    });

    // Start run with visualMatch enabled -> scores initial batch (1 call)
    const searchRes = await app.app.request('/api/searches/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        keywords: 'pajamas',
        unifiedFilters: createDefaultUnifiedFilter(createDefaultAppSettings()),
        sortOrder: 'relevance',
        marketplaces: ['ebay'],
        visualMatch: { enabled: true },
      }),
    });
    const sseText = await searchRes.text();
    const runId = sseText.match(/"searchRunId":"([^"]+)"/)?.[1];
    expect(runId).toBeTruthy();
    expect(scoreCalls).toHaveLength(1);

    // Load more with visualMatchEnabled: false -> skips scoring
    const loadMoreRes = await app.app.request(`/api/searches/${runId}/load-more`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marketplace: 'ebay', visualMatchEnabled: false }),
    });
    expect(loadMoreRes.status).toBe(200);
    await loadMoreRes.text();
    expect(scoreCalls).toHaveLength(1);

    // Retry with visualMatchEnabled: false -> skips scoring
    const retryOffRes = await app.app.request(`/api/searches/${runId}/retry/ebay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visualMatchEnabled: false }),
    });
    expect(retryOffRes.status).toBe(200);
    await retryOffRes.text();
    expect(scoreCalls).toHaveLength(1);

    // Retry with visualMatchEnabled: true -> scores newly fetched batch
    const retryOnRes = await app.app.request(`/api/searches/${runId}/retry/ebay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visualMatchEnabled: true }),
    });
    expect(retryOnRes.status).toBe(200);
    await retryOnRes.text();
    expect(scoreCalls).toHaveLength(2);
  });

  it('chunks large VisualScorer batches by maxPhotosPerBatch, merges results/embeddings, and respects AbortSignal between chunks', async () => {
    const referenceImagesDir = createTempReferenceDir();
    const readyStatus = {
      status: 'ready' as const,
      gpuName: 'RTX 5070 Ti',
      cudaAvailable: true,
      modelsLoaded: true,
      idleTimeoutMinutes: 15,
      indexImageCount: 1,
      indexTargetCount: 1,
      pipelineVersion: '1.0',
      errorMessage: null,
    };

    const scoreCalls: VisionSidecarScoreRequest[] = [];
    const embeddingCache = new VisualEmbeddingCache(20);
    const scorer = new VisualScorer({
      visionSidecarManager: {
        isInstalled: () => true,
        getStatus: async () => readyStatus,
        scoreBatch: async (req) => {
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
            }
          > = {};
          const embeddings: Record<string, VisionSidecarEmbedding> = {};
          for (const listing of req.listings) {
            const photo = listing.photos[0]!;
            embeddings[photo.photoUrl] = makeEmbedding(0.6);
            results[listing.listingKey] = {
              score: 0.77,
              patchScore: 0.8,
              colorScore: 0.7,
              targetId: 't1',
              targetName: 'Target 1',
              referenceImageId: 'img-1',
              referenceImageRelativePath: 't1/ref.png',
              matchedPhotoUrl: photo.photoUrl,
              matchedPhotoIndex: 0,
            };
          }
          return { ok: true, status: readyStatus, response: { results, embeddings } };
        },
      },
      getSettings: () => ({
        ...createDefaultAppSettings(),
        referenceImagesDir,
      }),
      embeddingCache,
      maxPhotosPerBatch: 3,
      photoFetch: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    });

    // 5 Listings with 1-2 photos each = 7 photos total -> must split into chunks of <= 3 photos
    const listings: Listing[] = [
      makeListing({
        marketplaceListingId: 'c1',
        photoUrls: ['https://img/c1-1.jpg', 'https://img/c1-2.jpg'],
      }),
      makeListing({
        marketplaceListingId: 'c2',
        photoUrls: ['https://img/c2-1.jpg'],
      }),
      makeListing({
        marketplaceListingId: 'c3',
        photoUrls: ['https://img/c3-1.jpg', 'https://img/c3-2.jpg'],
      }),
      makeListing({
        marketplaceListingId: 'c4',
        photoUrls: ['https://img/c4-1.jpg'],
      }),
      makeListing({
        marketplaceListingId: 'c5',
        photoUrls: ['https://img/c5-1.jpg'],
      }),
    ];

    const res = await scorer.scoreBatch({ listings });
    expect(scoreCalls.length).toBeGreaterThan(1);
    for (const call of scoreCalls) {
      const photoCount = call.listings.reduce((sum, entry) => sum + entry.photos.length, 0);
      expect(photoCount).toBeLessThanOrEqual(3);
    }
    expect(res.listings).toHaveLength(5);
    expect(res.listings.every((l) => l.visualMatch?.score === 0.77)).toBe(true);
    expect(embeddingCache.has('https://img/c1-1.jpg')).toBe(true);
    expect(embeddingCache.has('https://img/c5-1.jpg')).toBe(true);

    // AbortSignal triggered after first chunk stops subsequent chunks
    const abortController = new AbortController();
    let abortedCalls = 0;
    const abortingScorer = new VisualScorer({
      visionSidecarManager: {
        isInstalled: () => true,
        getStatus: async () => readyStatus,
        scoreBatch: async () => {
          abortedCalls += 1;
          abortController.abort();
          return { ok: true, status: readyStatus, response: { results: {} } };
        },
      },
      getSettings: () => ({
        ...createDefaultAppSettings(),
        referenceImagesDir,
      }),
      maxPhotosPerBatch: 3,
      photoFetch: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    });

    const abortedRes = await abortingScorer.scoreBatch({
      listings,
      clearExistingOnSkip: true,
      signal: abortController.signal,
    });
    expect(abortedCalls).toBe(1);
    expect(abortedRes.listings.every((l) => l.visualMatch === undefined)).toBe(true);
  });

  it('chunks 25+ Listings under the default VisualScorer batch photo limit (<= 12 photos per call)', async () => {
    const referenceImagesDir = createTempReferenceDir();
    const readyStatus = {
      status: 'ready' as const,
      gpuName: 'RTX 5070 Ti',
      cudaAvailable: true,
      modelsLoaded: true,
      idleTimeoutMinutes: 15,
      indexImageCount: 1,
      indexTargetCount: 1,
      pipelineVersion: '1.0',
      errorMessage: null,
    };

    const chunkPhotoCounts: number[] = [];
    const defaultScorer = new VisualScorer({
      visionSidecarManager: {
        isInstalled: () => true,
        getStatus: async () => readyStatus,
        scoreBatch: async (req) => {
          chunkPhotoCounts.push(req.listings.reduce((sum, entry) => sum + entry.photos.length, 0));
          return { ok: true, status: readyStatus, response: { results: {} } };
        },
      },
      getSettings: () => ({
        ...createDefaultAppSettings(),
        referenceImagesDir,
      }),
      photoFetch: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    });

    const listings = Array.from({ length: 25 }, (_, i) =>
      makeListing({ marketplaceListingId: `default-chunk-${i}` }),
    );
    await defaultScorer.scoreBatch({ listings });

    expect(chunkPhotoCounts.length).toBeGreaterThan(1);
    expect(chunkPhotoCounts.reduce((sum, count) => sum + count, 0)).toBe(25);
    for (const count of chunkPhotoCounts) {
      expect(count).toBeLessThanOrEqual(12);
    }
  });
});
