import type { AppSettings, Listing, VisualMatch, VisualStatusNotice } from '../shared/index.ts';
import type { FetchLike } from './adapters/types.ts';
import type {
  VisionSidecarEmbedding,
  VisionSidecarManager,
  VisionSidecarScoreListingInput,
  VisionSidecarScoreMatch,
  VisionSidecarScorePhotoInput,
} from './vision-sidecar-manager.ts';
import { VisualEmbeddingCache } from './visual-embedding-cache.ts';
import { discoverReferenceTargets, resolveReferenceImagesDir } from './visual-reference-library.ts';

const DEFAULT_PHOTO_CONCURRENCY = 6;
const DEFAULT_PHOTO_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_PHOTOS_PER_BATCH = 12;

export interface VisualScorerOptions {
  visionSidecarManager: Pick<VisionSidecarManager, 'isInstalled' | 'getStatus' | 'scoreBatch'>;
  getSettings: () => AppSettings;
  embeddingCache?: VisualEmbeddingCache;
  photoFetch?: FetchLike;
  photoConcurrency?: number;
  photoTimeoutMs?: number;
  maxPhotosPerBatch?: number;
}

export interface ScoreVisualBatchParams {
  listings: readonly Listing[];
  referenceTargetIds?: string[] | null;
  clearExistingOnSkip?: boolean;
  signal?: AbortSignal;
}

export interface ScoreVisualBatchResult {
  listings: Listing[];
  visualStatus?: VisualStatusNotice;
  cacheHits: number;
  cacheMisses: number;
}

export function listingVisualKey(listing: Listing): string {
  return `${listing.marketplace}:${listing.marketplaceListingId}`;
}

export function getListingPhotoUrls(listing: Listing): string[] {
  if (listing.photoUrls && listing.photoUrls.length > 0) {
    return listing.photoUrls.slice(0, 4);
  }
  if (listing.thumbnailUrl) {
    return [listing.thumbnailUrl];
  }
  return [];
}

async function runWithConcurrency<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  concurrency: number,
): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, tasks.length));

  async function worker() {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= tasks.length) {
        return;
      }
      const task = tasks[current];
      if (task) {
        results[current] = await task();
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function fetchPhotoBase64(
  url: string,
  photoFetch: FetchLike,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<string | null> {
  if (parentSignal?.aborted) {
    return null;
  }
  const timeoutController = new AbortController();
  const timer = globalThis.setTimeout(() => {
    timeoutController.abort(new Error(`Photo download timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const signal = parentSignal
    ? AbortSignal.any([parentSignal, timeoutController.signal])
    : timeoutController.signal;

  try {
    const response = await photoFetch(url, { signal });
    if (!response.ok) {
      return null;
    }
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0) {
      return null;
    }
    return Buffer.from(bytes).toString('base64');
  } catch {
    return null;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

function stripVisualMatch(listing: Listing): Listing {
  if (!listing.visualMatch) {
    return listing;
  }
  const { visualMatch: _removed, ...rest } = listing;
  return rest;
}

function finalizeSkippedListings(
  listings: readonly Listing[],
  clearExistingOnSkip?: boolean,
): Listing[] {
  return clearExistingOnSkip ? listings.map(stripVisualMatch) : [...listings];
}

function chunkSidecarListings(
  listings: readonly VisionSidecarScoreListingInput[],
  maxPhotosPerBatch: number,
): VisionSidecarScoreListingInput[][] {
  const chunks: VisionSidecarScoreListingInput[][] = [];
  let currentChunk: VisionSidecarScoreListingInput[] = [];
  let currentPhotoCount = 0;

  for (const listing of listings) {
    const listingPhotoCount = listing.photos.length;
    if (currentChunk.length > 0 && currentPhotoCount + listingPhotoCount > maxPhotosPerBatch) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentPhotoCount = 0;
    }
    currentChunk.push(listing);
    currentPhotoCount += listingPhotoCount;
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }
  return chunks;
}

/**
 * Modular batch visual scorer that downloads Listing search-grid photos with bounded concurrency
 * and scores them against active Reference Targets via VisionSidecarManager.
 */
export class VisualScorer {
  private readonly visionSidecarManager: Pick<
    VisionSidecarManager,
    'isInstalled' | 'getStatus' | 'scoreBatch'
  >;
  private readonly getSettings: () => AppSettings;
  private readonly embeddingCache: VisualEmbeddingCache;
  private readonly photoFetch: FetchLike;
  private readonly photoConcurrency: number;
  private readonly photoTimeoutMs: number;
  private readonly maxPhotosPerBatch: number;

  constructor(options: VisualScorerOptions) {
    this.visionSidecarManager = options.visionSidecarManager;
    this.getSettings = options.getSettings;
    this.embeddingCache = options.embeddingCache ?? new VisualEmbeddingCache();
    this.photoFetch = options.photoFetch ?? ((input, init) => globalThis.fetch(input, init));
    this.photoConcurrency = options.photoConcurrency ?? DEFAULT_PHOTO_CONCURRENCY;
    this.photoTimeoutMs = options.photoTimeoutMs ?? DEFAULT_PHOTO_TIMEOUT_MS;
    this.maxPhotosPerBatch = Math.max(1, options.maxPhotosPerBatch ?? DEFAULT_MAX_PHOTOS_PER_BATCH);
  }

  isInstalled(): boolean {
    return this.visionSidecarManager.isInstalled();
  }

  async scoreBatch(params: ScoreVisualBatchParams): Promise<ScoreVisualBatchResult> {
    if (params.listings.length === 0) {
      return { listings: [], cacheHits: 0, cacheMisses: 0 };
    }

    if (!this.visionSidecarManager.isInstalled()) {
      return {
        listings: finalizeSkippedListings(params.listings, params.clearExistingOnSkip),
        cacheHits: 0,
        cacheMisses: 0,
        visualStatus: {
          status: 'not_installed',
          message: 'Visual matching sidecar is not installed. Showing unscored Listings.',
        },
      };
    }

    const settings = this.getSettings();
    const referenceDir = resolveReferenceImagesDir(settings.referenceImagesDir);
    const activeTargetIds =
      params.referenceTargetIds !== undefined
        ? params.referenceTargetIds
        : settings.activeReferenceTargetIds;

    if (activeTargetIds && activeTargetIds.length === 0) {
      return {
        listings: finalizeSkippedListings(params.listings, params.clearExistingOnSkip),
        cacheHits: 0,
        cacheMisses: 0,
        visualStatus: {
          status: 'no_targets',
          message: 'No active Reference Targets selected. Showing unscored Listings.',
        },
      };
    }

    const discovered = discoverReferenceTargets(referenceDir);
    if (!discovered.exists || discovered.targets.length === 0) {
      return {
        listings: finalizeSkippedListings(params.listings, params.clearExistingOnSkip),
        cacheHits: 0,
        cacheMisses: 0,
        visualStatus: {
          status: 'no_targets',
          message: 'No Reference Targets found in the reference images directory.',
        },
      };
    }

    interface PhotoTask {
      listingKey: string;
      photoIndex: number;
      photoUrl: string;
      cachedEmbedding?: VisionSidecarEmbedding;
    }

    const tasks: PhotoTask[] = [];
    const uncachedUrlSet = new Set<string>();
    let cacheHits = 0;
    let cacheMisses = 0;

    for (const listing of params.listings) {
      const key = listingVisualKey(listing);
      const urls = getListingPhotoUrls(listing);
      urls.forEach((photoUrl, photoIndex) => {
        const cachedEmbedding = this.embeddingCache.get(photoUrl);
        if (cachedEmbedding) {
          cacheHits += 1;
          tasks.push({ listingKey: key, photoIndex, photoUrl, cachedEmbedding });
        } else {
          cacheMisses += 1;
          uncachedUrlSet.add(photoUrl);
          tasks.push({ listingKey: key, photoIndex, photoUrl });
        }
      });
    }

    if (tasks.length === 0) {
      return {
        listings: finalizeSkippedListings(params.listings, params.clearExistingOnSkip),
        cacheHits: 0,
        cacheMisses: 0,
      };
    }

    const uncachedUrls = Array.from(uncachedUrlSet);
    const downloadedByUrl = new Map<string, string | null>();
    if (uncachedUrls.length > 0) {
      const downloaded = await runWithConcurrency(
        uncachedUrls.map((photoUrl) => async () => {
          const imageBase64 = await fetchPhotoBase64(
            photoUrl,
            this.photoFetch,
            this.photoTimeoutMs,
            params.signal,
          );
          return { photoUrl, imageBase64 };
        }),
        this.photoConcurrency,
      );
      for (const item of downloaded) {
        downloadedByUrl.set(item.photoUrl, item.imageBase64);
      }
    }

    if (params.signal?.aborted) {
      return {
        listings: finalizeSkippedListings(params.listings, params.clearExistingOnSkip),
        cacheHits,
        cacheMisses,
      };
    }

    const photosByListing = new Map<string, VisionSidecarScorePhotoInput[]>();
    for (const task of tasks) {
      let photoInput: VisionSidecarScorePhotoInput | null = null;
      if (task.cachedEmbedding) {
        photoInput = {
          photoIndex: task.photoIndex,
          photoUrl: task.photoUrl,
          embedding: task.cachedEmbedding,
        };
      } else {
        const imageBase64 = downloadedByUrl.get(task.photoUrl);
        if (imageBase64) {
          photoInput = {
            photoIndex: task.photoIndex,
            photoUrl: task.photoUrl,
            imageBase64,
          };
        }
      }
      if (!photoInput) {
        continue;
      }
      let list = photosByListing.get(task.listingKey);
      if (!list) {
        list = [];
        photosByListing.set(task.listingKey, list);
      }
      list.push(photoInput);
    }

    const sidecarListings: VisionSidecarScoreListingInput[] = [];
    for (const [listingKey, photos] of photosByListing.entries()) {
      if (photos.length > 0) {
        sidecarListings.push({ listingKey, photos });
      }
    }

    if (sidecarListings.length === 0) {
      return {
        listings: finalizeSkippedListings(params.listings, params.clearExistingOnSkip),
        cacheHits,
        cacheMisses,
      };
    }

    const chunks = chunkSidecarListings(sidecarListings, this.maxPhotosPerBatch);
    const resultsMap: Record<string, VisionSidecarScoreMatch | null> = {};

    for (const chunk of chunks) {
      if (params.signal?.aborted) {
        return {
          listings: finalizeSkippedListings(params.listings, params.clearExistingOnSkip),
          cacheHits,
          cacheMisses,
        };
      }

      const chunkHasUncached = chunk.some((entry) =>
        entry.photos.some((photo) => Boolean(photo.imageBase64)),
      );
      const scoreResult = await this.visionSidecarManager.scoreBatch(
        {
          referenceDir,
          activeTargetIds,
          returnEmbeddings: chunkHasUncached,
          listings: chunk,
        },
        params.signal,
      );

      if (params.signal?.aborted) {
        return {
          listings: finalizeSkippedListings(params.listings, params.clearExistingOnSkip),
          cacheHits,
          cacheMisses,
        };
      }

      if (!scoreResult.ok || !scoreResult.response) {
        return {
          listings: finalizeSkippedListings(params.listings, params.clearExistingOnSkip),
          cacheHits,
          cacheMisses,
          visualStatus: {
            status: scoreResult.status.status,
            message:
              scoreResult.status.errorMessage ??
              'Visual matching sidecar is unavailable. Showing unscored Listings.',
          },
        };
      }

      if (scoreResult.response.embeddings) {
        for (const [photoUrl, embedding] of Object.entries(scoreResult.response.embeddings)) {
          this.embeddingCache.set(photoUrl, embedding);
        }
      }

      Object.assign(resultsMap, scoreResult.response.results);
    }

    const scoredListings = params.listings.map((listing) => {
      const match = resultsMap[listingVisualKey(listing)];
      if (!match) {
        return stripVisualMatch(listing);
      }
      const visualMatch: VisualMatch = {
        score: match.score,
        patchScore: match.patchScore,
        colorScore: match.colorScore,
        ...(match.localScore !== undefined ? { localScore: match.localScore } : {}),
        ...(typeof match.localMatcher === 'string' && match.localMatcher.length > 0
          ? { localMatcher: match.localMatcher }
          : {}),
        targetId: match.targetId,
        targetName: match.targetName,
        referenceImageId: match.referenceImageId,
        referenceImageRelativePath: match.referenceImageRelativePath,
        matchedPhotoUrl: match.matchedPhotoUrl,
        matchedPhotoIndex: match.matchedPhotoIndex,
      };
      return {
        ...listing,
        visualMatch,
      };
    });

    return { listings: scoredListings, cacheHits, cacheMisses };
  }
}
