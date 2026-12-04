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

    // Highlight threshold slider: default 65%, 1 match >= 65%, all 3 Listings remain visible
    expect(screen.getByText(/1 match ≥ 65%/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Matches only/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /Matches only/i })).not.toBeInTheDocument();

    const highPill = screen.getByRole('button', { name: /84%/i });
    const lowPill = screen.getByRole('button', { name: /51%/i });
    expect(highPill).toHaveClass('visual-score-pill-match');
    expect(lowPill).toHaveClass('visual-score-pill-muted');

    // Raise threshold to 90% -> 0 matches >= 90%, both pills muted, all 3 cards still visible
    const slider = screen.getByLabelText(/Highlight threshold/i);
    fireEvent.change(slider, { target: { value: '90' } });
    expect(screen.getByText(/0 matches ≥ 90%/i)).toBeInTheDocument();
    expect(highPill).toHaveClass('visual-score-pill-muted');
    expect(within(screen.getByTestId('listing-grid')).getAllByRole('article')).toHaveLength(3);

    // Hovering score pill reveals popover="hint" tooltip with target name, Photo 2, and Reference Image
    await user.hover(highPill);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toBeVisible();
    expect(tooltip).toHaveAttribute('popover', 'hint');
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
});
