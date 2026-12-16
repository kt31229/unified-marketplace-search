import type {
  Listing,
  MarketplaceId,
  MarketplaceStatus,
  SearchSseEvent,
  TranslationDiagnostic,
} from '../../../src/shared/index.ts';

export function encodeSseEvent(evt: SearchSseEvent): Uint8Array {
  return new TextEncoder().encode(`event: ${evt.event}\ndata: ${JSON.stringify(evt.data)}\n\n`);
}

export function createSseResponse(events: readonly SearchSseEvent[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encodeSseEvent(evt));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

export function makeDiagnostics(
  marketplaces: readonly MarketplaceId[],
): Partial<Record<MarketplaceId, TranslationDiagnostic>> {
  const map: Partial<Record<MarketplaceId, TranslationDiagnostic>> = {};
  for (const mp of marketplaces) {
    map[mp] = {
      marketplace: mp,
      status: 'exact',
      notices: [],
      nativeSearchUrl: `https://example.com/search/${mp}`,
    };
  }
  return map;
}

export function makeStatuses(
  marketplaces: readonly MarketplaceId[],
  overrides: Partial<Record<MarketplaceId, Partial<MarketplaceStatus>>> = {},
): Partial<Record<MarketplaceId, MarketplaceStatus>> {
  const map: Partial<Record<MarketplaceId, MarketplaceStatus>> = {};
  for (const mp of marketplaces) {
    map[mp] = {
      marketplace: mp,
      runStatus: 'success',
      translationStatus: 'exact',
      notices: [],
      nativeSearchUrl: `https://example.com/search/${mp}`,
      loadedCount: 1,
      droppedMalformedCount: 0,
      errorMessage: null,
      ...overrides[mp],
    };
  }
  return map;
}

export function makeListing(
  marketplace: MarketplaceId,
  id: string,
  overrides: Partial<Listing> = {},
): Listing {
  return {
    marketplace,
    marketplaceListingId: id,
    url: `https://example.com/${marketplace}/${id}`,
    title: `${marketplace} ${id}`,
    price: 50,
    shippingPrice: 0,
    shippingType: 'free',
    listingFormat: 'fixed_price',
    bidCount: null,
    buyNowPrice: null,
    thumbnailUrl: `https://example.com/${id}.jpg`,
    conditionLabel: 'Good',
    locationLabel: 'Seattle, WA',
    listedAt: '2026-11-22T00:00:00Z',
    adapterRank: 1,
    ...overrides,
  };
}
