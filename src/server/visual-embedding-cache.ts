import type { VisionSidecarEmbedding } from './vision-sidecar-manager.ts';

export const DEFAULT_VISUAL_EMBEDDING_CACHE_MAX_ENTRIES = 1000;

/**
 * Bounded in-memory LRU cache of encoded Listing photo embeddings (Stage 1 embeddings
 * plus compact base64 Stage 2 payloads) keyed by photoUrl.
 * Never persisted to disk across server restarts.
 */
export class VisualEmbeddingCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, VisionSidecarEmbedding>();

  constructor(maxEntries = DEFAULT_VISUAL_EMBEDDING_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.entries.size;
  }

  has(photoUrl: string): boolean {
    return this.entries.has(photoUrl);
  }

  get(photoUrl: string): VisionSidecarEmbedding | undefined {
    const existing = this.entries.get(photoUrl);
    if (!existing) {
      return undefined;
    }
    // Refresh recency in insertion-ordered Map
    this.entries.delete(photoUrl);
    this.entries.set(photoUrl, existing);
    return existing;
  }

  set(photoUrl: string, embedding: VisionSidecarEmbedding): void {
    if (this.entries.has(photoUrl)) {
      this.entries.delete(photoUrl);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(photoUrl, embedding);
  }

  clear(): void {
    this.entries.clear();
  }
}
