import { z } from 'zod';

export const MARKETPLACE_IDS = ['ebay', 'poshmark', 'mercari', 'facebook'] as const;
export const BROWSER_MARKETPLACE_IDS = ['facebook', 'poshmark', 'mercari'] as const;

export const MarketplaceIdSchema = z.enum(MARKETPLACE_IDS);
export const MarketplaceSchema = MarketplaceIdSchema;
export const BrowserMarketplaceIdSchema = z.enum(BROWSER_MARKETPLACE_IDS);

export const ConditionTierSchema = z.enum(['new', 'like_new', 'good', 'fair', 'poor']);
export const FulfillmentModeSchema = z.enum(['any', 'shipping', 'local_pickup']);
export const SortOrderSchema = z.enum(['relevance', 'newest', 'price_asc', 'price_desc']);

export const ShippingTypeSchema = z.enum([
  'free',
  'known',
  'buyer_paid_unknown',
  'local_pickup_only',
  'unknown',
]);

export const ListingFormatSchema = z.enum(['fixed_price', 'auction']);
export const TranslationStatusSchema = z.enum(['exact', 'broadened', 'skipped_unsupported']);

export const MarketplaceRunStatusSchema = z.enum([
  'running',
  'success',
  'empty',
  'skipped_unsupported',
  'unconfigured',
  'challenge_or_auth_required',
  'timeout',
  'parse_error',
  'network_error',
]);

export const BrowserChannelSchema = z.enum(['chrome', 'msedge']);

export const FacebookCityHubSchema = z.object({
  slug: z.string().trim().min(1, 'Hub slug is required'),
  label: z.string().trim().min(1, 'Hub label is required'),
  enabled: z.boolean(),
});

export type MarketplaceId = z.infer<typeof MarketplaceIdSchema>;
export type Marketplace = MarketplaceId;
export type BrowserMarketplaceId = z.infer<typeof BrowserMarketplaceIdSchema>;
export type ConditionTier = z.infer<typeof ConditionTierSchema>;
export type FulfillmentMode = z.infer<typeof FulfillmentModeSchema>;
export type SortOrder = z.infer<typeof SortOrderSchema>;
export type ShippingType = z.infer<typeof ShippingTypeSchema>;
export type ListingFormat = z.infer<typeof ListingFormatSchema>;
export type TranslationStatus = z.infer<typeof TranslationStatusSchema>;
export type MarketplaceRunStatus = z.infer<typeof MarketplaceRunStatusSchema>;
export type BrowserChannel = z.infer<typeof BrowserChannelSchema>;
export type FacebookCityHub = z.infer<typeof FacebookCityHubSchema>;

export const MARKETPLACE_LABELS: Record<MarketplaceId, string> = {
  ebay: 'eBay',
  poshmark: 'Poshmark',
  mercari: 'Mercari US',
  facebook: 'Facebook Marketplace',
};

export const DEFAULT_FACEBOOK_CITY_HUBS: FacebookCityHub[] = [
  { slug: 'seattle', label: 'Seattle, WA', enabled: true },
  { slug: 'sanfrancisco', label: 'San Francisco, CA', enabled: true },
  { slug: 'la', label: 'Los Angeles, CA', enabled: true },
  { slug: 'denver', label: 'Denver, CO', enabled: true },
  { slug: 'dallas', label: 'Dallas, TX', enabled: true },
  { slug: 'chicago', label: 'Chicago, IL', enabled: true },
  { slug: 'atlanta', label: 'Atlanta, GA', enabled: true },
  { slug: 'nyc', label: 'New York, NY', enabled: true },
];

export function createDefaultFacebookCityHubs(): FacebookCityHub[] {
  return DEFAULT_FACEBOOK_CITY_HUBS.map((hub) => ({ ...hub }));
}

export const UnifiedFilterSchema = z
  .object({
    priceMin: z.number().nonnegative().nullable().optional(),
    priceMax: z.number().nonnegative().nullable().optional(),
    conditions: z.array(ConditionTierSchema).default([]),
    fulfillment: FulfillmentModeSchema.default('any'),
    facebookLocationSlugs: z.array(z.string().trim().min(1)).default([]),
    facebookRadiusMiles: z.number().positive().default(500),
    localPickupPostalCode: z.string().trim().nullable().optional(),
    localPickupRadiusMiles: z.number().positive().nullable().optional(),
  })
  .refine(
    (filter) =>
      filter.priceMin == null || filter.priceMax == null || filter.priceMin <= filter.priceMax,
    {
      message: 'Minimum price must be less than or equal to maximum price',
      path: ['priceMax'],
    },
  );

export type UnifiedFilter = z.infer<typeof UnifiedFilterSchema>;

export const VisualMatchSchema = z.object({
  score: z.number().min(0).max(1),
  patchScore: z.number().min(0).max(1),
  colorScore: z.number().min(0).max(1),
  localScore: z.number().min(0).max(1).nullable().optional(),
  localMatcher: z.string().min(1).optional(),
  targetId: z.string().min(1),
  targetName: z.string().min(1),
  referenceImageId: z.string().min(1),
  referenceImageRelativePath: z.string().min(1),
  matchedPhotoUrl: z.string().url(),
  matchedPhotoIndex: z.number().int().nonnegative(),
});

export type VisualMatch = z.infer<typeof VisualMatchSchema>;

export const VisualStatusNoticeSchema = z.object({
  status: z.string().min(1),
  message: z.string().nullable().optional(),
});

export type VisualStatusNotice = z.infer<typeof VisualStatusNoticeSchema>;

export const ListingSchema = z.object({
  marketplace: MarketplaceIdSchema,
  marketplaceListingId: z.string().min(1),
  url: z.string().url(),
  title: z.string().min(1),
  price: z.number().nonnegative(),
  shippingPrice: z.number().nonnegative().nullable(),
  shippingType: ShippingTypeSchema,
  listingFormat: ListingFormatSchema,
  bidCount: z.number().int().nonnegative().nullable(),
  buyNowPrice: z.number().nonnegative().nullable(),
  thumbnailUrl: z.string().url().nullable(),
  photoUrls: z.array(z.string().url()).max(4).optional(),
  conditionLabel: z.string().nullable(),
  locationLabel: z.string().nullable(),
  listedAt: z.string().nullable(),
  adapterRank: z.number().int().nonnegative(),
  hubSlug: z.string().nullable().optional(),
  visualMatch: VisualMatchSchema.optional(),
});

export type Listing = z.infer<typeof ListingSchema>;

export const TranslationDiagnosticSchema = z.object({
  marketplace: MarketplaceIdSchema,
  status: TranslationStatusSchema,
  notices: z.array(z.string()),
  nativeSearchUrl: z.string().url(),
});

export type TranslationDiagnostic = z.infer<typeof TranslationDiagnosticSchema>;

export const MarketplaceStatusSchema = z.object({
  marketplace: MarketplaceIdSchema,
  runStatus: MarketplaceRunStatusSchema,
  translationStatus: TranslationStatusSchema,
  notices: z.array(z.string()),
  nativeSearchUrl: z.string().url(),
  loadedCount: z.number().int().nonnegative(),
  droppedMalformedCount: z.number().int().nonnegative(),
  errorMessage: z.string().nullable().optional(),
  completedCities: z.number().int().nonnegative().optional(),
  totalCities: z.number().int().nonnegative().optional(),
  currentCityLabel: z.string().nullable().optional(),
  stoppedByUser: z.boolean().optional(),
  retryAttempt: z.number().int().positive().optional(),
  retryMax: z.number().int().positive().optional(),
});

export type MarketplaceStatus = z.infer<typeof MarketplaceStatusSchema>;

export const SavedSearchVisualMatchConfigSchema = z.object({
  enabled: z.boolean().default(false),
  referenceTargetIds: z.array(z.string().min(1)).nullable().default(null),
  matchThreshold: z.number().min(0.3).max(0.95).default(0.65),
});

export type SavedSearchVisualMatchConfig = z.infer<typeof SavedSearchVisualMatchConfigSchema>;

export const SavedSearchSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1),
  keywords: z.string().trim().min(1),
  unifiedFilters: UnifiedFilterSchema,
  marketplaces: z.array(MarketplaceIdSchema).min(1),
  sortOrder: SortOrderSchema,
  visualMatchConfig: SavedSearchVisualMatchConfigSchema.optional(),
  createdAt: z.string(),
  lastRunAt: z.string().nullable(),
});

export type SavedSearch = z.infer<typeof SavedSearchSchema>;

export const CreateSavedSearchInputSchema = z.object({
  name: z.string().trim().min(1, 'Saved Search name is required'),
  keywords: z.string().trim().min(1, 'Enter search keywords'),
  unifiedFilters: UnifiedFilterSchema,
  marketplaces: z.array(MarketplaceIdSchema).min(1, 'Select at least one Marketplace'),
  sortOrder: SortOrderSchema.default('relevance'),
  visualMatchConfig: SavedSearchVisualMatchConfigSchema.optional(),
});

export type CreateSavedSearchInput = z.infer<typeof CreateSavedSearchInputSchema>;

export const UpdateSavedSearchInputSchema = z
  .object({
    name: z.string().trim().min(1, 'Saved Search name is required').optional(),
    keywords: z.string().trim().min(1, 'Enter search keywords').optional(),
    unifiedFilters: UnifiedFilterSchema.optional(),
    marketplaces: z.array(MarketplaceIdSchema).min(1, 'Select at least one Marketplace').optional(),
    sortOrder: SortOrderSchema.optional(),
    visualMatchConfig: SavedSearchVisualMatchConfigSchema.optional(),
  })
  .refine(
    (input) =>
      input.name !== undefined ||
      input.keywords !== undefined ||
      input.unifiedFilters !== undefined ||
      input.marketplaces !== undefined ||
      input.sortOrder !== undefined ||
      input.visualMatchConfig !== undefined,
    { message: 'Provide at least one field to update' },
  );

export type UpdateSavedSearchInput = z.infer<typeof UpdateSavedSearchInputSchema>;

export function suggestSavedSearchName(keywords: string, unifiedFilters?: UnifiedFilter): string {
  const base = keywords.trim() || 'Saved Search';
  if (!unifiedFilters) {
    return base;
  }

  const parts: string[] = [];
  if (unifiedFilters.priceMin != null && unifiedFilters.priceMax != null) {
    parts.push(`$${unifiedFilters.priceMin}–$${unifiedFilters.priceMax}`);
  } else if (unifiedFilters.priceMin != null) {
    parts.push(`$${unifiedFilters.priceMin}+`);
  } else if (unifiedFilters.priceMax != null) {
    parts.push(`≤$${unifiedFilters.priceMax}`);
  }

  if (unifiedFilters.fulfillment === 'local_pickup') {
    parts.push('Local Pickup');
  } else if (unifiedFilters.fulfillment === 'shipping') {
    parts.push('Shipping');
  }

  return parts.length > 0 ? `${base} (${parts.join(' · ')})` : base;
}

export const WatchlistEntrySchema = z.object({
  marketplace: MarketplaceIdSchema,
  marketplaceListingId: z.string().min(1),
  url: z.string().url(),
  title: z.string().min(1),
  price: z.number().nonnegative().nullable(),
  shippingPrice: z.number().nonnegative().nullable(),
  thumbnailUrl: z.string().url().nullable(),
  cachedThumbnailPath: z.string().nullable(),
  savedAt: z.string(),
});

export type WatchlistEntry = z.infer<typeof WatchlistEntrySchema>;

export const WatchlistSortOrderSchema = z.enum(['saved_desc', 'price_asc', 'price_desc']);
export type WatchlistSortOrder = z.infer<typeof WatchlistSortOrderSchema>;

export const WatchlistSnapshotInputSchema = z.object({
  marketplace: MarketplaceIdSchema,
  marketplaceListingId: z.string().min(1),
  url: z.string().url(),
  title: z.string().min(1),
  price: z.number().nonnegative().nullable().optional().default(null),
  shippingPrice: z.number().nonnegative().nullable().optional().default(null),
  thumbnailUrl: z.string().url().nullable().optional().default(null),
});

export type WatchlistSnapshotInput = z.infer<typeof WatchlistSnapshotInputSchema>;

export const CreateWatchlistEntryRequestSchema = z.union([
  z.object({ listing: WatchlistSnapshotInputSchema }).transform((v) => v.listing),
  WatchlistSnapshotInputSchema,
]);

export const MarketplaceRetryConfigSchema = z.object({
  enabled: z.boolean(),
  maxRetries: z.number().int().min(1).max(5),
  delaySeconds: z.number().min(0).max(60),
});

export type MarketplaceRetryConfig = z.infer<typeof MarketplaceRetryConfigSchema>;

export const MarketplaceRetrySettingsSchema = z.object({
  ebay: MarketplaceRetryConfigSchema,
  poshmark: MarketplaceRetryConfigSchema,
  mercari: MarketplaceRetryConfigSchema,
  facebook: MarketplaceRetryConfigSchema,
});

export type MarketplaceRetrySettings = z.infer<typeof MarketplaceRetrySettingsSchema>;

export const DEFAULT_MARKETPLACE_RETRY_CONFIG: MarketplaceRetryConfig = {
  enabled: true,
  maxRetries: 1,
  delaySeconds: 2,
};

export function createDefaultMarketplaceRetrySettings(): MarketplaceRetrySettings {
  return {
    ebay: { ...DEFAULT_MARKETPLACE_RETRY_CONFIG },
    poshmark: { ...DEFAULT_MARKETPLACE_RETRY_CONFIG },
    mercari: { ...DEFAULT_MARKETPLACE_RETRY_CONFIG },
    facebook: { ...DEFAULT_MARKETPLACE_RETRY_CONFIG },
  };
}

export const FACEBOOK_COOLDOWN_PROFILE_IDS = ['conservative', 'balanced', 'fast'] as const;
export const FacebookCooldownProfileSchema = z.enum(FACEBOOK_COOLDOWN_PROFILE_IDS);
export type FacebookCooldownProfile = z.infer<typeof FacebookCooldownProfileSchema>;

export const FACEBOOK_COOLDOWN_PROFILES: Record<
  FacebookCooldownProfile,
  { label: string; minMs: number; maxMs: number }
> = {
  conservative: { label: 'Conservative (3–5s)', minMs: 3_000, maxMs: 5_000 },
  balanced: { label: 'Balanced (1.5–3s)', minMs: 1_500, maxMs: 3_000 },
  fast: { label: 'Fast (1–2.5s)', minMs: 1_000, maxMs: 2_500 },
};

export const ReferenceImageSchema = z.object({
  id: z.string().min(1),
  filename: z.string().min(1),
  relativePath: z.string().min(1),
  isSwatch: z.boolean(),
  isTexture: z.boolean().optional(),
  masked: z.boolean().default(false),
  sha256: z.string().optional(),
});

export type ReferenceImage = z.infer<typeof ReferenceImageSchema>;

export const ReferenceTargetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(['directory', 'file']),
  imageCount: z.number().int().nonnegative(),
  swatchCount: z.number().int().nonnegative(),
  textureCount: z.number().int().nonnegative().optional(),
  images: z.array(ReferenceImageSchema),
});

export type ReferenceTarget = z.infer<typeof ReferenceTargetSchema>;

export const VisionSidecarStatusValueSchema = z.enum([
  'ready',
  'idle',
  'not_installed',
  'starting',
  'error',
]);

export type VisionSidecarStatusValue = z.infer<typeof VisionSidecarStatusValueSchema>;

export const VisionSidecarStatusSchema = z.object({
  status: VisionSidecarStatusValueSchema,
  gpuName: z.string().nullable().default(null),
  cudaAvailable: z.boolean().default(false),
  modelsLoaded: z.boolean().default(false),
  idleTimeoutMinutes: z.number().int().min(1).max(240).default(15),
  indexImageCount: z.number().int().nonnegative().default(0),
  indexTargetCount: z.number().int().nonnegative().default(0),
  pipelineVersion: z.string().nullable().default(null),
  errorMessage: z.string().nullable().default(null),
});

export type VisionSidecarStatus = z.infer<typeof VisionSidecarStatusSchema>;

export const VisionSidecarHealthResponseSchema = VisionSidecarStatusSchema;
export type VisionSidecarHealthResponse = VisionSidecarStatus;

export const VisualIndexedImageStatusSchema = z.object({
  id: z.string(),
  relativePath: z.string(),
  isSwatch: z.boolean(),
  isTexture: z.boolean().optional(),
  masked: z.boolean(),
});

export const VisualIndexedTargetSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  imageCount: z.number().int().nonnegative(),
  swatchCount: z.number().int().nonnegative(),
  textureCount: z.number().int().nonnegative().optional(),
  images: z.array(VisualIndexedImageStatusSchema),
});

export const VisualIndexSummarySchema = z.object({
  totalImages: z.number().int().nonnegative(),
  indexedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  removedCount: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative(),
  targets: z.array(VisualIndexedTargetSummarySchema).optional(),
});

export type VisualIndexSummary = z.infer<typeof VisualIndexSummarySchema>;

export const VisualIndexRebuildResponseSchema = z.object({
  ok: z.boolean(),
  status: VisionSidecarStatusSchema,
  result: VisualIndexSummarySchema.nullable(),
});

export type VisualIndexRebuildResponse = z.infer<typeof VisualIndexRebuildResponseSchema>;

export const VisualTargetsResponseSchema = z.object({
  referenceImagesDir: z.string().nullable(),
  resolvedReferenceImagesDir: z.string(),
  exists: z.boolean(),
  targets: z.array(ReferenceTargetSchema),
  activeReferenceTargetIds: z.array(z.string().min(1)).nullable(),
  indexResult: VisualIndexSummarySchema.nullable().optional(),
  sidecarStatus: VisionSidecarStatusSchema.optional(),
});

export type VisualTargetsResponse = z.infer<typeof VisualTargetsResponseSchema>;

export const AppSettingsSchema = z.object({
  browserChannel: BrowserChannelSchema,
  homePostalCode: z.string().trim().nullable(),
  defaultLocalPickupRadiusMiles: z.number().int().positive().max(500),
  homeFacebookCitySlug: z.string().trim().nullable(),
  facebookRadiusMiles: z.number().int().positive().max(500).default(500),
  facebookCityHubs: z.array(FacebookCityHubSchema),
  facebookCooldownProfile: FacebookCooldownProfileSchema.default('conservative'),
  retrySettings: MarketplaceRetrySettingsSchema.default(createDefaultMarketplaceRetrySettings),
  referenceImagesDir: z.string().trim().nullable().default(null),
  activeReferenceTargetIds: z.array(z.string().min(1)).nullable().default(null),
  visualSidecarIdleTimeoutMinutes: z.number().int().min(1).max(240).default(15),
  defaultVisualMatchThreshold: z.number().min(0.3).max(0.95).default(0.65),
});

export type AppSettings = z.infer<typeof AppSettingsSchema>;

export function createDefaultAppSettings(): AppSettings {
  return {
    browserChannel: 'chrome',
    homePostalCode: null,
    defaultLocalPickupRadiusMiles: 50,
    homeFacebookCitySlug: null,
    facebookRadiusMiles: 500,
    facebookCityHubs: createDefaultFacebookCityHubs(),
    facebookCooldownProfile: 'conservative',
    retrySettings: createDefaultMarketplaceRetrySettings(),
    referenceImagesDir: null,
    activeReferenceTargetIds: null,
    visualSidecarIdleTimeoutMinutes: 15,
    defaultVisualMatchThreshold: 0.65,
  };
}

export const EbaySecretsStatusSchema = z.object({
  configured: z.boolean(),
  origin: z.enum(['env', 'file', 'none']),
  clientId: z.string().nullable(),
  clientSecretMasked: z.string().nullable(),
});

export type EbaySecretsStatus = z.infer<typeof EbaySecretsStatusSchema>;

export const BrowserProfileStatusSchema = z.object({
  exists: z.boolean(),
  activeContext: z.boolean(),
});

export type BrowserProfileStatus = z.infer<typeof BrowserProfileStatusSchema>;

export const SettingsResponseSchema = z.object({
  settings: AppSettingsSchema,
  ebay: EbaySecretsStatusSchema,
  dataDir: z.string(),
  browserProfiles: z.record(BrowserMarketplaceIdSchema, BrowserProfileStatusSchema),
});

export type SettingsResponse = z.infer<typeof SettingsResponseSchema>;

export const UpdateEbayCredentialsInputSchema = z.object({
  clientId: z.string().trim().min(1).nullable().optional(),
  clientSecret: z.string().trim().optional(),
  client_id: z.string().trim().min(1).nullable().optional(),
  client_secret: z.string().trim().optional(),
  clear: z.boolean().optional(),
});

export type UpdateEbayCredentialsInput = z.infer<typeof UpdateEbayCredentialsInputSchema>;

export const UpdateSettingsInputSchema = z.object({
  settings: AppSettingsSchema.partial().optional(),
  ebay: UpdateEbayCredentialsInputSchema.optional(),
});

export type UpdateSettingsInput = z.infer<typeof UpdateSettingsInputSchema>;

export const SearchVisualMatchRequestSchema = z.object({
  enabled: z.boolean(),
  referenceTargetIds: z.array(z.string().min(1)).nullable().optional(),
});

export type SearchVisualMatchRequest = z.infer<typeof SearchVisualMatchRequestSchema>;

export const SearchRequestSchema = z.object({
  keywords: z.string().trim().min(1, 'Enter search keywords'),
  unifiedFilters: UnifiedFilterSchema,
  marketplaces: z.array(MarketplaceIdSchema).min(1, 'Select at least one Marketplace'),
  sortOrder: SortOrderSchema.default('relevance'),
  refresh: z.boolean().optional(),
  visualMatch: SearchVisualMatchRequestSchema.optional(),
});

export type SearchRequest = z.infer<typeof SearchRequestSchema>;

export const VisualMatchSyncOptionsSchema = z.object({
  visualMatchEnabled: z.boolean().optional(),
  referenceTargetIds: z.array(z.string().min(1)).nullable().optional(),
});

export type VisualMatchSyncOptions = z.infer<typeof VisualMatchSyncOptionsSchema>;

export const LoadMoreRequestSchema = VisualMatchSyncOptionsSchema.extend({
  marketplace: MarketplaceIdSchema.optional(),
});

export type LoadMoreRequest = z.infer<typeof LoadMoreRequestSchema>;

export const RetryMarketplaceRequestSchema = VisualMatchSyncOptionsSchema;

export type RetryMarketplaceRequest = z.infer<typeof RetryMarketplaceRequestSchema>;

export const RescoreRequestSchema = z.object({
  referenceTargetIds: z.array(z.string().min(1)).nullable().optional(),
});

export type RescoreRequest = z.infer<typeof RescoreRequestSchema>;

export const RescoreResponseSchema = z.object({
  searchRunId: z.string().min(1),
  listings: z.array(ListingSchema),
  cacheHits: z.number().int().min(0),
  cacheMisses: z.number().int().min(0),
  visualStatus: VisualStatusNoticeSchema.optional(),
});

export type RescoreResponse = z.infer<typeof RescoreResponseSchema>;

export const SearchRunStartedEventSchema = z.object({
  searchRunId: z.string().min(1),
  diagnostics: z.record(MarketplaceIdSchema, TranslationDiagnosticSchema),
  statuses: z.record(MarketplaceIdSchema, MarketplaceStatusSchema),
  visualStatus: VisualStatusNoticeSchema.optional(),
});

export type SearchRunStartedEvent = z.infer<typeof SearchRunStartedEventSchema>;

export const MarketplaceStatusEventSchema = z.object({
  searchRunId: z.string().min(1),
  status: MarketplaceStatusSchema,
});

export type MarketplaceStatusEvent = z.infer<typeof MarketplaceStatusEventSchema>;

export const ListingsBatchEventSchema = z.object({
  searchRunId: z.string().min(1),
  marketplace: MarketplaceIdSchema,
  cityHub: z.string().optional(),
  listings: z.array(ListingSchema),
  hasMore: z.boolean(),
  visualStatus: VisualStatusNoticeSchema.optional(),
});

export type ListingsBatchEvent = z.infer<typeof ListingsBatchEventSchema>;

export const RunCompleteEventSchema = z.object({
  searchRunId: z.string().min(1),
  statuses: z.record(MarketplaceIdSchema, MarketplaceStatusSchema),
  visualStatus: VisualStatusNoticeSchema.optional(),
});

export type RunCompleteEvent = z.infer<typeof RunCompleteEventSchema>;

export type SearchSseEvent =
  | { event: 'run_started'; data: SearchRunStartedEvent }
  | { event: 'marketplace_status'; data: MarketplaceStatusEvent }
  | { event: 'listings_batch'; data: ListingsBatchEvent }
  | { event: 'run_complete'; data: RunCompleteEvent };

export function createDefaultUnifiedFilter(
  settings?: Pick<
    AppSettings,
    'facebookCityHubs' | 'facebookRadiusMiles' | 'homePostalCode' | 'defaultLocalPickupRadiusMiles'
  >,
): UnifiedFilter {
  const hubs = settings?.facebookCityHubs ?? DEFAULT_FACEBOOK_CITY_HUBS;
  return {
    priceMin: null,
    priceMax: null,
    conditions: [],
    fulfillment: 'any',
    facebookLocationSlugs: hubs.filter((h) => h.enabled).map((h) => h.slug),
    facebookRadiusMiles: settings?.facebookRadiusMiles ?? 500,
    localPickupPostalCode: settings?.homePostalCode ?? null,
    localPickupRadiusMiles: settings?.defaultLocalPickupRadiusMiles ?? 50,
  };
}
