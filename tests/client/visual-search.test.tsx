// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/client/App.tsx';
import { createDefaultAppSettings, type Listing } from '../../src/shared/index.ts';

afterEach(() => {
  cleanup();
});

function makeSseStream(
  events: Array<{ event: string; data: unknown }>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const payload = events
    .map((evt) => `event: ${evt.event}\ndata: ${JSON.stringify(evt.data)}\n\n`)
    .join('');

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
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

function createBaseFetchMock(options: {
  onSearchStream?: (body: Record<string, unknown>) => Array<{ event: string; data: unknown }>;
  defaultVisualMatchThreshold?: number;
}) {
  const searchRequests: Array<Record<string, unknown>> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/settings') {
      return new Response(
        JSON.stringify({
          settings: {
            ...createDefaultAppSettings(),
            defaultVisualMatchThreshold: options.defaultVisualMatchThreshold ?? 0.65,
          },
          ebay: { configured: true, origin: 'file', clientId: 'id', clientSecretMasked: '***' },
          dataDir: '/tmp/ums',
          browserProfiles: {
            facebook: { exists: false, activeContext: false },
            poshmark: { exists: false, activeContext: false },
            mercari: { exists: false, activeContext: false },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === '/api/watchlist') {
      return new Response(JSON.stringify({ entries: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === '/api/saved-searches') {
      return new Response(JSON.stringify({ savedSearches: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === '/api/searches/stream') {
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      searchRequests.push(parsedBody);
      const events = options.onSearchStream?.(parsedBody) ?? [];
      return new Response(makeSseStream(events), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });

  return { fetchMock, searchRequests };
}

describe('Search Visual Match UI & card comparison', () => {
  it('sends plain search when Visual Match toggle is off and arms visualMatch when toggled on', async () => {
    const user = userEvent.setup();
    const { fetchMock, searchRequests } = createBaseFetchMock({
      onSearchStream: () => [
        {
          event: 'run_started',
          data: {
            searchRunId: 'run-1',
            diagnostics: {},
            statuses: {
              ebay: {
                marketplace: 'ebay',
                runStatus: 'success',
                translationStatus: 'exact',
                notices: [],
                nativeSearchUrl: 'https://ebay.com',
                loadedCount: 0,
                droppedMalformedCount: 0,
              },
            },
          },
        },
        {
          event: 'run_complete',
          data: {
            searchRunId: 'run-1',
            statuses: {
              ebay: {
                marketplace: 'ebay',
                runStatus: 'success',
                translationStatus: 'exact',
                notices: [],
                nativeSearchUrl: 'https://ebay.com',
                loadedCount: 0,
                droppedMalformedCount: 0,
              },
            },
          },
        },
      ],
    });

    render(<App fetchImpl={fetchMock} />);
    const visualToggle = await screen.findByRole('button', { name: /^Visual Match$/i });
    expect(visualToggle).toHaveAttribute('aria-pressed', 'false');

    const getSubmitSearchButton = () =>
      screen
        .getAllByRole('button', { name: 'Search' })
        .find((el) => el.getAttribute('type') === 'submit')!;

    const input = screen.getByLabelText('Search keywords');
    await user.type(input, 'fleece pajamas');
    await user.click(getSubmitSearchButton());

    await waitFor(() => expect(searchRequests).toHaveLength(1));
    expect(searchRequests[0]?.visualMatch).toBeUndefined();

    // Now arm Visual Match and search again
    await user.click(visualToggle);
    expect(visualToggle).toHaveAttribute('aria-pressed', 'true');
    await user.click(getSubmitSearchButton());

    await waitFor(() => expect(searchRequests).toHaveLength(2));
    expect(searchRequests[1]?.visualMatch).toEqual({ enabled: true });
  });

  it('auto-selects Visual Match sort, switches post-run sort without re-scraping, updates threshold slider, and renders pill tooltip + comparison dialog', async () => {
    const user = userEvent.setup();

    const highMatch = makeListing({
      marketplace: 'ebay',
      marketplaceListingId: 'high-1',
      title: 'Polar Bear Fleece Pajamas',
      price: 45,
      adapterRank: 2,
      visualMatch: {
        score: 0.84,
        patchScore: 0.89,
        colorScore: 0.72,
        targetId: 'polar-bears',
        targetName: 'Polar Bears Fleece',
        referenceImageId: 'ref-1',
        referenceImageRelativePath: 'polar-bears/swatch.png',
        matchedPhotoUrl: 'https://images.example.com/high-1-p2.jpg',
        matchedPhotoIndex: 1,
      },
    });
    const lowMatch = makeListing({
      marketplace: 'poshmark',
      marketplaceListingId: 'low-1',
      title: 'Blue Winter Pajamas',
      price: 15,
      adapterRank: 0,
      visualMatch: {
        score: 0.51,
        patchScore: 0.54,
        colorScore: 0.43,
        targetId: 'polar-bears',
        targetName: 'Polar Bears Fleece',
        referenceImageId: 'ref-1',
        referenceImageRelativePath: 'polar-bears/swatch.png',
        matchedPhotoUrl: 'https://images.example.com/low-1.jpg',
        matchedPhotoIndex: 0,
      },
    });
    const unscored = makeListing({
      marketplace: 'mercari',
      marketplaceListingId: 'unscored-1',
      title: 'Plain Blue Pajamas',
      price: 10,
      adapterRank: 1,
    });

    const { fetchMock, searchRequests } = createBaseFetchMock({
      defaultVisualMatchThreshold: 0.65,
      onSearchStream: () => [
        {
          event: 'run_started',
          data: {
            searchRunId: 'run-visual',
            diagnostics: {},
            statuses: {
              ebay: {
                marketplace: 'ebay',
                runStatus: 'running',
                translationStatus: 'exact',
                notices: [],
                nativeSearchUrl: 'https://ebay.com',
                loadedCount: 0,
                droppedMalformedCount: 0,
              },
            },
          },
        },
        {
          event: 'listings_batch',
          data: {
            searchRunId: 'run-visual',
            marketplace: 'ebay',
            listings: [lowMatch, unscored, highMatch],
            hasMore: false,
          },
        },
        {
          event: 'run_complete',
          data: {
            searchRunId: 'run-visual',
            statuses: {
              ebay: {
                marketplace: 'ebay',
                runStatus: 'success',
                translationStatus: 'exact',
                notices: [],
                nativeSearchUrl: 'https://ebay.com',
                loadedCount: 3,
                droppedMalformedCount: 0,
              },
            },
          },
        },
      ],
    });

    render(<App fetchImpl={fetchMock} />);
    await user.click(await screen.findByRole('button', { name: /^Visual Match$/i }));
    await user.type(screen.getByLabelText('Search keywords'), 'pajamas');
    const submitBtn = screen
      .getAllByRole('button', { name: 'Search' })
      .find((el) => el.getAttribute('type') === 'submit')!;
    await user.click(submitBtn);

    await waitFor(() => expect(screen.getByTestId('listing-grid')).toBeInTheDocument());

    // Auto-selected Visual Match sort ranks highMatch -> lowMatch -> unscored
    const grid = screen.getByTestId('listing-grid');
    const cardHeadings = within(grid)
      .getAllByRole('article')
      .map((card) => card.textContent ?? '');
    expect(cardHeadings[0]).toContain('Polar Bear Fleece Pajamas');
    expect(cardHeadings[1]).toContain('Blue Winter Pajamas');
    expect(cardHeadings[2]).toContain('Plain Blue Pajamas');

    // Post-run display sort switches to price_asc without re-scraping
    const displaySort = screen.getByLabelText('Display sort');
    expect(displaySort).toHaveValue('visual_match');
    await user.selectOptions(displaySort, 'price_asc');
    expect(searchRequests).toHaveLength(1);

    const priceOrderedCards = within(screen.getByTestId('listing-grid'))
      .getAllByRole('article')
      .map((card) => card.textContent ?? '');
    expect(priceOrderedCards[0]).toContain('Plain Blue Pajamas');
    expect(priceOrderedCards[1]).toContain('Blue Winter Pajamas');
    expect(priceOrderedCards[2]).toContain('Polar Bear Fleece Pajamas');

    await user.selectOptions(displaySort, 'visual_match');
    expect(searchRequests).toHaveLength(1);

    // Match threshold slider: default 65%, 1 match >= 65%, all 3 Listings remain visible
    expect(screen.getByText(/1 match ≥ 65%/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Matches only/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /Matches only/i })).not.toBeInTheDocument();

    const highPill = screen.getByRole('button', { name: /84%/i });
    const lowPill = screen.getByRole('button', { name: /51%/i });
    expect(highPill).toHaveClass('visual-score-pill-match');
    expect(highPill.closest('article')).toHaveClass('listing-card-visual-match');
    expect(lowPill).toHaveClass('visual-score-pill-muted');
    expect(lowPill.closest('article')).not.toHaveClass('listing-card-visual-match');

    // Raise threshold to 90% -> 0 matches >= 90%, both pills muted, all 3 cards still visible
    const slider = screen.getByLabelText(/Match threshold/i);
    fireEvent.change(slider, { target: { value: '90' } });
    expect(screen.getByText(/0 matches ≥ 90%/i)).toBeInTheDocument();
    expect(highPill).toHaveClass('visual-score-pill-muted');
    expect(highPill.closest('article')).not.toHaveClass('listing-card-visual-match');
    expect(within(screen.getByTestId('listing-grid')).getAllByRole('article')).toHaveLength(3);

    // Hovering score pill reveals popover="hint" tooltip with target name, Photo 2, and Reference Image
    const pillAnchorMatch = (highPill.getAttribute('style') ?? '').match(
      /anchor-name:\s*(--visual-pill-[^;]+)/,
    );
    expect(pillAnchorMatch).not.toBeNull();
    await user.hover(highPill);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toBeVisible();
    expect(tooltip).toHaveAttribute('popover', 'hint');
    expect(tooltip.getAttribute('style') ?? '').toContain(
      `position-anchor: ${pillAnchorMatch![1]}`,
    );
    expect(tooltip).toHaveTextContent('Polar Bears Fleece');
    expect(tooltip).toHaveTextContent('Photo 2');
    const refImg = within(tooltip).getByRole('img');
    expect(refImg).toHaveAttribute(
      'src',
      '/api/visual/reference-image?path=polar-bears%2Fswatch.png',
    );

    // Clicking score pill opens native <dialog> side-by-side comparison with patch/color breakdown
    await user.click(highPill);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Polar Bears Fleece');
    expect(dialog).toHaveTextContent('84%');
    expect(dialog).toHaveTextContent('89%');
    expect(dialog).toHaveTextContent('72%');
    const imgs = within(dialog).getAllByRole('img');
    expect(imgs.map((img) => img.getAttribute('src'))).toEqual([
      'https://images.example.com/high-1-p2.jpg',
      '/api/visual/reference-image?path=polar-bears%2Fswatch.png',
    ]);

    await user.click(within(dialog).getByRole('button', { name: /Close/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens hover popover on Visual Match toggle with active Reference Target summary and re-scores loaded Listings in place', async () => {
    const user = userEvent.setup();
    const rescoreRequests: Array<{ url: string; body: unknown }> = [];
    const plainListingA = makeListing({
      marketplaceListingId: 'a',
      title: 'Listing Alpha',
      price: 20,
      adapterRank: 0,
    });
    const plainListingB = makeListing({
      marketplaceListingId: 'b',
      title: 'Listing Beta',
      price: 30,
      adapterRank: 1,
    });

    const searchRequests: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings') {
        return new Response(
          JSON.stringify({
            settings: {
              ...createDefaultAppSettings(),
              defaultVisualMatchThreshold: 0.65,
              activeReferenceTargetIds: ['t1'],
            },
            ebay: { configured: true, origin: 'file', clientId: 'id', clientSecretMasked: '***' },
            dataDir: '/tmp/ums',
            browserProfiles: {
              facebook: { exists: false, activeContext: false },
              poshmark: { exists: false, activeContext: false },
              mercari: { exists: false, activeContext: false },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/api/visual/targets') {
        return new Response(
          JSON.stringify({
            referenceImagesDir: null,
            resolvedReferenceImagesDir: '/tmp/ref',
            exists: true,
            targets: [
              { id: 't1', name: 'Polar Bears', imageCount: 2, swatchCount: 1, images: [] },
              { id: 't2', name: 'Space Shuttles', imageCount: 1, swatchCount: 0, images: [] },
            ],
            activeReferenceTargetIds: ['t1'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/api/watchlist') {
        return new Response(JSON.stringify({ entries: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/saved-searches') {
        return new Response(JSON.stringify({ savedSearches: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/searches/stream') {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        searchRequests.push(parsedBody);
        return new Response(
          makeSseStream([
            {
              event: 'run_started',
              data: {
                searchRunId: 'run-rescore-1',
                diagnostics: {},
                statuses: {
                  ebay: {
                    marketplace: 'ebay',
                    runStatus: 'success',
                    translationStatus: 'exact',
                    notices: [],
                    nativeSearchUrl: 'https://ebay.com',
                    loadedCount: 2,
                    droppedMalformedCount: 0,
                  },
                },
              },
            },
            {
              event: 'listings_batch',
              data: {
                searchRunId: 'run-rescore-1',
                marketplace: 'ebay',
                listings: [plainListingA, plainListingB],
                hasMore: false,
              },
            },
            {
              event: 'run_complete',
              data: {
                searchRunId: 'run-rescore-1',
                statuses: {
                  ebay: {
                    marketplace: 'ebay',
                    runStatus: 'success',
                    translationStatus: 'exact',
                    notices: [],
                    nativeSearchUrl: 'https://ebay.com',
                    loadedCount: 2,
                    droppedMalformedCount: 0,
                  },
                },
              },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      if (url === '/api/searches/run-rescore-1/rescore') {
        rescoreRequests.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
        return new Response(
          JSON.stringify({
            searchRunId: 'run-rescore-1',
            cacheHits: 0,
            cacheMisses: 2,
            listings: [
              {
                ...plainListingA,
                visualMatch: {
                  score: 0.42,
                  patchScore: 0.45,
                  colorScore: 0.35,
                  targetId: 't1',
                  targetName: 'Polar Bears',
                  referenceImageId: 'img-1',
                  referenceImageRelativePath: 't1/ref.png',
                  matchedPhotoUrl: 'https://images.example.com/a.jpg',
                  matchedPhotoIndex: 0,
                },
              },
              {
                ...plainListingB,
                visualMatch: {
                  score: 0.91,
                  patchScore: 0.94,
                  colorScore: 0.84,
                  targetId: 't1',
                  targetName: 'Polar Bears',
                  referenceImageId: 'img-1',
                  referenceImageRelativePath: 't1/ref.png',
                  matchedPhotoUrl: 'https://images.example.com/b.jpg',
                  matchedPhotoIndex: 0,
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(<App fetchImpl={fetchMock} />);

    // Hover Visual Match toggle before searching -> popover opens with target summary & disabled re-score button
    const visualToggle = screen.getByRole('button', { name: 'Visual Match' });
    await user.hover(visualToggle);
    const popover = screen.getByRole('region', { name: /Visual Match options/i });
    expect(popover).toBeVisible();
    expect(popover).toHaveAttribute('popover');
    expect(popover).toHaveTextContent('1 of 2 Reference Targets selected');
    const rescoreBtn = within(popover).getByRole('button', { name: /Re-score loaded Listings/i });
    expect(rescoreBtn).toBeDisabled();
    await user.unhover(visualToggle);

    // Run a plain search (Visual Match off)
    await user.type(screen.getByLabelText('Search keywords'), 'pajamas');
    await user.click(within(screen.getByRole('main')).getByRole('button', { name: 'Search' }));
    await screen.findByText('Listing Alpha');
    expect(searchRequests).toHaveLength(1);

    // Hover Visual Match toggle again -> re-score button is now enabled
    await user.hover(visualToggle);
    expect(popover).toBeVisible();
    expect(rescoreBtn).toBeEnabled();

    // Click Re-score loaded Listings -> calls POST /api/searches/run-rescore-1/rescore with zero Marketplace re-queries
    await user.click(rescoreBtn);
    await waitFor(() => {
      expect(rescoreRequests).toHaveLength(1);
    });
    expect(rescoreRequests[0]).toEqual({
      url: '/api/searches/run-rescore-1/rescore',
      body: { referenceTargetIds: ['t1'] },
    });
    expect(searchRequests).toHaveLength(1);

    // Rankings, scores, and match count update in place (Listing Beta 91% ranks above Listing Alpha 42%)
    await waitFor(() => {
      const cards = within(screen.getByTestId('listing-grid'))
        .getAllByRole('article')
        .map((card) => card.textContent ?? '');
      expect(cards[0]).toContain('Listing Beta');
      expect(cards[0]).toContain('91%');
      expect(cards[1]).toContain('Listing Alpha');
      expect(cards[1]).toContain('42%');
    });
    expect(screen.getByText(/1 match ≥ 65%/i)).toBeInTheDocument();
  });

  it('keeps the Visual Match popover anchored and open across the hover bridge onto Re-score loaded Listings', async () => {
    const { fetchMock } = createBaseFetchMock({});

    render(<App fetchImpl={fetchMock} />);

    const visualToggle = await screen.findByRole('button', { name: 'Visual Match' });
    expect(visualToggle.getAttribute('style') ?? '').toContain(
      'anchor-name: --visual-match-trigger',
    );

    fireEvent.mouseEnter(visualToggle);
    const popover = screen.getByRole('region', { name: /Visual Match options/i });
    expect(popover).toBeVisible();
    expect(popover.getAttribute('style') ?? '').toContain(
      'position-anchor: --visual-match-trigger',
    );

    // Moving across the gap from the button into the popover keeps it open
    fireEvent.mouseLeave(visualToggle);
    fireEvent.mouseEnter(popover);
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(popover).toBeVisible();

    // Leaving the popover closes it after the hover-bridge delay
    fireEvent.mouseLeave(popover);
    await waitFor(() => {
      expect(popover).not.toBeVisible();
    });
  });

  it('places Match threshold before Display sort and pins Display sort to the right of the toolbar', async () => {
    const user = userEvent.setup();
    const scored = makeListing({
      marketplace: 'ebay',
      marketplaceListingId: 'pin-1',
      title: 'Polar Bear Fleece',
      price: 30,
      visualMatch: {
        score: 0.85,
        patchScore: 0.88,
        colorScore: 0.78,
        targetId: 'polar-bears',
        targetName: 'Polar Bears Fleece',
        referenceImageId: 'ref-1',
        referenceImageRelativePath: 'polar-bears/swatch.png',
        matchedPhotoUrl: 'https://images.example.com/pin-1.jpg',
        matchedPhotoIndex: 0,
      },
    });

    const { fetchMock } = createBaseFetchMock({
      onSearchStream: () => [
        {
          event: 'run_started',
          data: {
            searchRunId: 'run-pin',
            diagnostics: {},
            statuses: {
              ebay: {
                marketplace: 'ebay',
                runStatus: 'running',
                translationStatus: 'exact',
                notices: [],
                nativeSearchUrl: 'https://ebay.com',
                loadedCount: 0,
                droppedMalformedCount: 0,
              },
            },
          },
        },
        {
          event: 'listings_batch',
          data: {
            searchRunId: 'run-pin',
            marketplace: 'ebay',
            listings: [scored],
            hasMore: false,
          },
        },
        {
          event: 'run_complete',
          data: {
            searchRunId: 'run-pin',
            statuses: {
              ebay: {
                marketplace: 'ebay',
                runStatus: 'success',
                translationStatus: 'exact',
                notices: [],
                nativeSearchUrl: 'https://ebay.com',
                loadedCount: 1,
                droppedMalformedCount: 0,
              },
            },
          },
        },
      ],
    });

    render(<App fetchImpl={fetchMock} />);
    await user.click(await screen.findByRole('button', { name: /^Visual Match$/i }));
    await user.type(screen.getByLabelText('Search keywords'), 'fleece');
    await user.click(within(screen.getByRole('main')).getByRole('button', { name: /^Search$/i }));

    const thresholdSlider = await screen.findByLabelText('Match threshold');
    const displaySortSelect = screen.getByLabelText('Display sort');
    const displaySortLabel = displaySortSelect.closest('label');

    expect(
      thresholdSlider.compareDocumentPosition(displaySortSelect) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(displaySortLabel).not.toBeNull();
    expect(displaySortLabel?.className).toContain('ml-auto');
  });

  it('auto-selects Visual Match: Newest when fetch Sort order is Newest and live re-buckets when Match threshold changes', async () => {
    const user = userEvent.setup();
    const matchOlderHigh = makeListing({
      marketplaceListingId: 'match-older-high',
      title: 'Match Older High',
      listedAt: '2026-12-01T10:00:00Z',
      visualMatch: {
        score: 0.9,
        patchScore: 0.92,
        colorScore: 0.85,
        targetId: 'polar-bears',
        targetName: 'Polar Bears Fleece',
        referenceImageId: 'img-1',
        referenceImageRelativePath: 'polar-bears/front.jpg',
        matchedPhotoUrl: 'https://images.example.com/match-older-high.jpg',
        matchedPhotoIndex: 0,
      },
    });
    const matchNewerMid = makeListing({
      marketplaceListingId: 'match-newer-mid',
      title: 'Match Newer Mid',
      listedAt: '2026-12-06T10:00:00Z',
      visualMatch: {
        score: 0.7,
        patchScore: 0.72,
        colorScore: 0.65,
        targetId: 'polar-bears',
        targetName: 'Polar Bears Fleece',
        referenceImageId: 'img-1',
        referenceImageRelativePath: 'polar-bears/front.jpg',
        matchedPhotoUrl: 'https://images.example.com/match-newer-mid.jpg',
        matchedPhotoIndex: 0,
      },
    });
    const belowNewest = makeListing({
      marketplaceListingId: 'below-newest',
      title: 'Below Newest',
      listedAt: '2026-12-07T12:00:00Z',
      visualMatch: {
        score: 0.5,
        patchScore: 0.52,
        colorScore: 0.45,
        targetId: 'polar-bears',
        targetName: 'Polar Bears Fleece',
        referenceImageId: 'img-1',
        referenceImageRelativePath: 'polar-bears/front.jpg',
        matchedPhotoUrl: 'https://images.example.com/below-newest.jpg',
        matchedPhotoIndex: 0,
      },
    });
    const unscored = makeListing({
      marketplaceListingId: 'unscored-item',
      title: 'Unscored Item',
      listedAt: '2026-12-07T15:00:00Z',
    });

    const { fetchMock } = createBaseFetchMock({
      onSearchStream: () => [
        {
          event: 'run_started',
          data: {
            searchRunId: 'run-newest',
            diagnostics: {},
            statuses: {
              ebay: {
                marketplace: 'ebay',
                runStatus: 'running',
                translationStatus: 'exact',
                notices: [],
                nativeSearchUrl: 'https://ebay.com',
                loadedCount: 0,
                droppedMalformedCount: 0,
              },
            },
          },
        },
        {
          event: 'listings_batch',
          data: {
            searchRunId: 'run-newest',
            marketplace: 'ebay',
            listings: [belowNewest, unscored, matchOlderHigh, matchNewerMid],
            hasMore: false,
          },
        },
        {
          event: 'run_complete',
          data: {
            searchRunId: 'run-newest',
            statuses: {
              ebay: {
                marketplace: 'ebay',
                runStatus: 'success',
                translationStatus: 'exact',
                notices: [],
                nativeSearchUrl: 'https://ebay.com',
                loadedCount: 4,
                droppedMalformedCount: 0,
              },
            },
          },
        },
      ],
    });

    render(<App fetchImpl={fetchMock} />);
    await user.selectOptions(await screen.findByLabelText('Sort order'), 'newest');
    await user.click(screen.getByRole('button', { name: /^Visual Match$/i }));
    await user.type(screen.getByLabelText('Search keywords'), 'fleece');
    await user.click(within(screen.getByRole('main')).getByRole('button', { name: /^Search$/i }));

    const displaySort = (await screen.findByLabelText('Display sort')) as HTMLSelectElement;
    expect(displaySort.value).toBe('visual_match_newest');
    expect(screen.getByRole('option', { name: 'Visual Match: Best' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Visual Match: Newest' })).toBeInTheDocument();

    const getOrderedTitles = () =>
      Array.from(screen.getByTestId('listing-grid').querySelectorAll('article')).map(
        (card) => card.querySelector('a:not(.listing-thumb-link)')?.textContent ?? '',
      );

    // At default 65% Match threshold: Match Newer Mid (70%, Dec 6) -> Match Older High (90%, Dec 1) -> Below Newest (50%, Dec 7) -> Unscored
    expect(getOrderedTitles()).toEqual([
      'Match Newer Mid',
      'Match Older High',
      'Below Newest',
      'Unscored Item',
    ]);
    expect(screen.getByRole('button', { name: '70%' }).closest('article')).toHaveClass(
      'listing-card-visual-match',
    );
    expect(screen.getByRole('button', { name: '50%' }).closest('article')).not.toHaveClass(
      'listing-card-visual-match',
    );

    // Raise Match threshold to 80%: Match Newer Mid drops into the < 80% bucket below Match Older High, ahead of Below Newest
    const slider = screen.getByLabelText('Match threshold');
    fireEvent.change(slider, { target: { value: '80' } });
    expect(getOrderedTitles()).toEqual([
      'Match Older High',
      'Below Newest',
      'Match Newer Mid',
      'Unscored Item',
    ]);
    expect(screen.getByRole('button', { name: '70%' }).closest('article')).not.toHaveClass(
      'listing-card-visual-match',
    );
    expect(screen.getByRole('button', { name: '90%' }).closest('article')).toHaveClass(
      'listing-card-visual-match',
    );
  });
});
