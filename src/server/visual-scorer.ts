import type { AppSettings, Listing, VisualMatch, VisualStatusNotice } from '../shared/index.ts';
import type { FetchLike } from './adapters/types.ts';
import type {
  VisionSidecarManager,
  VisionSidecarScoreListingInput,
  VisionSidecarScorePhotoInput,
} from './vision-sidecar-manager.ts';
import { discoverReferenceTargets, resolveReferenceImagesDir } from './visual-reference-library.ts';

const DEFAULT_PHOTO_CONCURRENCY = 6;
const DEFAULT_PHOTO_TIMEOUT_MS = 8_000;

export interface VisualScorerOptions {
  visionSidecarManager: Pick<VisionSidecarManager, 'isInstalled' | 'getStatus' | 'scoreBatch'>;
  getSettings: () => AppSettings;
  photoFetch?: FetchLike;
  photoConcurrency?: number;
  photoTimeoutMs?: number;
}

export interface ScoreVisualBatchParams {
  listings: readonly Listing[];
  referenceTargetIds?: string[] | null;
  signal?: AbortSignal;
}

export interface ScoreVisualBatchResult {
  listings: Listing[];
  visualStatus?: VisualStatusNotice;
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
  private readonly photoFetch: FetchLike;
  private readonly photoConcurrency: number;
  private readonly photoTimeoutMs: number;

  constructor(options: VisualScorerOptions) {
    this.visionSidecarManager = options.visionSidecarManager;
    this.getSettings = options.getSettings;
    this.photoFetch = options.photoFetch ?? ((input, init) => globalThis.fetch(input, init));
    this.photoConcurrency = options.photoConcurrency ?? DEFAULT_PHOTO_CONCURRENCY;
    this.photoTimeoutMs = options.photoTimeoutMs ?? DEFAULT_PHOTO_TIMEOUT_MS;
  }

  isInstalled(): boolean {
    return this.visionSidecarManager.isInstalled();
  }

  async scoreBatch(params: ScoreVisualBatchParams): Promise<ScoreVisualBatchResult> {
    if (params.listings.length === 0) {
      return { listings: [] };
    }

    if (!this.visionSidecarManager.isInstalled()) {
      return {
        listings: [...params.listings],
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
        listings: [...params.listings],
        visualStatus: {
          status: 'no_targets',
          message: 'No active Reference Targets selected. Showing unscored Listings.',
        },
      };
    }

    const discovered = discoverReferenceTargets(referenceDir);
    if (!discovered.exists || discovered.targets.length === 0) {
      return {
        listings: [...params.listings],
        visualStatus: {
          status: 'no_targets',
          message: 'No Reference Targets found in the reference images directory.',
        },
      };
    }

    interface PhotoDownloadTask {
      listingKey: string;
      photoIndex: number;
      photoUrl: string;
    }

    const tasks: PhotoDownloadTask[] = [];
    for (const listing of params.listings) {
      const key = listingVisualKey(listing);
      const urls = getListingPhotoUrls(listing);
      urls.forEach((photoUrl, photoIndex) => {
        tasks.push({ listingKey: key, photoIndex, photoUrl });
      });
    }

    if (tasks.length === 0) {
      return { listings: [...params.listings] };
    }

    const downloaded = await runWithConcurrency(
      tasks.map((task) => async () => {
        const imageBase64 = await fetchPhotoBase64(
          task.photoUrl,
          this.photoFetch,
          this.photoTimeoutMs,
          params.signal,
        );
        return { ...task, imageBase64 };
      }),
      this.photoConcurrency,
    );

    if (params.signal?.aborted) {
      return { listings: [...params.listings] };
    }

    const photosByListing = new Map<string, VisionSidecarScorePhotoInput[]>();
    for (const item of downloaded) {
      if (!item.imageBase64) {
        continue;
      }
      let list = photosByListing.get(item.listingKey);
      if (!list) {
        list = [];
        photosByListing.set(item.listingKey, list);
      }
      list.push({
        photoIndex: item.photoIndex,
        photoUrl: item.photoUrl,
        imageBase64: item.imageBase64,
      });
    }

    const sidecarListings: VisionSidecarScoreListingInput[] = [];
    for (const [listingKey, photos] of photosByListing.entries()) {
      if (photos.length > 0) {
        sidecarListings.push({ listingKey, photos });
      }
    }

    if (sidecarListings.length === 0) {
      return { listings: [...params.listings] };
    }

    const scoreResult = await this.visionSidecarManager.scoreBatch(
      {
        referenceDir,
        activeTargetIds,
        returnEmbeddings: false,
        listings: sidecarListings,
      },
      params.signal,
    );

    if (!scoreResult.ok || !scoreResult.response) {
      return {
        listings: [...params.listings],
        visualStatus: {
          status: scoreResult.status.status,
          message:
            scoreResult.status.errorMessage ??
            'Visual matching sidecar is unavailable. Showing unscored Listings.',
        },
      };
    }

    const resultsMap = scoreResult.response.results;
    const scoredListings = params.listings.map((listing) => {
      const match = resultsMap[listingVisualKey(listing)];
      if (!match) {
        return listing;
      }
      const visualMatch: VisualMatch = {
        score: match.score,
        patchScore: match.patchScore,
        colorScore: match.colorScore,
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

    return { listings: scoredListings };
  }
}
