// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/client/App.tsx';
import {
  createDefaultAppSettings,
  type SettingsResponse,
  type VisionSidecarStatus,
  type VisualTargetsResponse,
} from '../../src/shared/index.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createSseResponse(events: Array<{ event: string; data: unknown }>): Response {
  const encoder = new TextEncoder();
  const payload = events
    .map((evt) => `event: ${evt.event}\ndata: ${JSON.stringify(evt.data)}\n\n`)
    .join('');

  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
}

function createMockSettingsResponse(): SettingsResponse {
  return {
    settings: createDefaultAppSettings(),
    ebay: {
      configured: true,
      origin: 'file',
      clientId: 'ebay-client-1',
      clientSecretMasked: '••••••••a9f2',
    },
    dataDir: 'C:\\Users\\test\\AppData\\Local\\unified-marketplace-search',
    browserProfiles: {
      facebook: { exists: false, activeContext: false },
      poshmark: { exists: false, activeContext: false },
      mercari: { exists: false, activeContext: false },
    },
  };
}

function createInitialVisualTargets(): VisualTargetsResponse {
  return {
    referenceImagesDir: null,
    resolvedReferenceImagesDir: 'C:\\workspace\\reference_images',
    exists: true,
    activeReferenceTargetIds: null,
    targets: [
      {
        id: 'polar-bears',
        name: 'polar-bears',
        kind: 'directory',
        imageCount: 2,
        swatchCount: 1,
        images: [
          {
            id: 'polar-bears/full.png',
            filename: 'full.png',
            relativePath: 'polar-bears/full.png',
            isSwatch: false,
            masked: false,
          },
          {
            id: 'polar-bears/fabric-swatch.jpg',
            filename: 'fabric-swatch.jpg',
            relativePath: 'polar-bears/fabric-swatch.jpg',
            isSwatch: true,
            masked: false,
          },
        ],
      },
      {
        id: 'space_shuttles.png',
        name: 'space_shuttles',
        kind: 'file',
        imageCount: 1,
        swatchCount: 0,
        images: [
          {
            id: 'space_shuttles.png',
            filename: 'space_shuttles.png',
            relativePath: 'space_shuttles.png',
            isSwatch: false,
            masked: false,
          },
        ],
      },
    ],
  };
}

function createWorkbenchFetchMock(initialSidecarStatus: VisionSidecarStatus['status'] = 'idle') {
  let settingsState = createMockSettingsResponse();
  let targetsState = createInitialVisualTargets();
  let sidecarState: VisionSidecarStatus = {
    status: initialSidecarStatus,
    gpuName: initialSidecarStatus === 'ready' ? 'RTX 5070 Ti' : null,
    cudaAvailable: initialSidecarStatus === 'ready',
    modelsLoaded: initialSidecarStatus === 'ready',
    idleTimeoutMinutes: 15,
    indexImageCount: initialSidecarStatus === 'ready' ? 3 : 0,
    indexTargetCount: initialSidecarStatus === 'ready' ? 2 : 0,
    pipelineVersion: initialSidecarStatus === 'ready' ? 'birefnet-dinov2-vitl14_reg-lab-v1' : null,
    errorMessage: null,
  };
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });

    if (url === '/api/settings' && method === 'GET') {
      return new Response(JSON.stringify(settingsState), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/settings' && method === 'PUT') {
      if (body?.settings) {
        settingsState = {
          ...settingsState,
          settings: {
            ...settingsState.settings,
            ...body.settings,
          },
        };
        targetsState = {
          ...targetsState,
          referenceImagesDir: settingsState.settings.referenceImagesDir,
          activeReferenceTargetIds: settingsState.settings.activeReferenceTargetIds,
        };
        sidecarState = {
          ...sidecarState,
          idleTimeoutMinutes: settingsState.settings.visualSidecarIdleTimeoutMinutes,
        };
      }
      return new Response(JSON.stringify(settingsState), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/saved-searches' && method === 'GET') {
      return new Response(JSON.stringify({ savedSearches: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/watchlist' && method === 'GET') {
      return new Response(JSON.stringify({ entries: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/visual/targets' && method === 'GET') {
      return new Response(JSON.stringify(targetsState), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/visual/status' && method === 'GET') {
      return new Response(JSON.stringify(sidecarState), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/visual/sidecar/start' && method === 'POST') {
      sidecarState = {
        ...sidecarState,
        status: 'ready',
        gpuName: 'RTX 5070 Ti',
        cudaAvailable: true,
        modelsLoaded: true,
        indexImageCount: 3,
        indexTargetCount: 2,
      };
      return new Response(JSON.stringify(sidecarState), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/visual/sidecar/stop' && method === 'POST') {
      sidecarState = {
        ...sidecarState,
        status: 'idle',
        gpuName: null,
        cudaAvailable: false,
        modelsLoaded: false,
      };
      return new Response(JSON.stringify(sidecarState), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/visual/index/rebuild' && method === 'POST') {
      sidecarState = {
        ...sidecarState,
        status: 'ready',
        gpuName: 'RTX 5070 Ti',
        cudaAvailable: true,
        modelsLoaded: true,
        indexImageCount: 3,
        indexTargetCount: 2,
      };
      return new Response(
        JSON.stringify({
          ok: true,
          status: sidecarState,
          result: {
            totalImages: 3,
            indexedCount: 3,
            skippedCount: 0,
            removedCount: 0,
            elapsedMs: 42,
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }

    if (url === '/api/visual/rescan' && method === 'POST') {
      targetsState = {
        ...targetsState,
        targets: [
          ...targetsState.targets,
          {
            id: 'red-stripes',
            name: 'red-stripes',
            kind: 'directory',
            imageCount: 1,
            swatchCount: 1,
            images: [
              {
                id: 'red-stripes/swatch.png',
                filename: 'swatch.png',
                relativePath: 'red-stripes/swatch.png',
                isSwatch: true,
                masked: false,
              },
            ],
          },
        ],
      };
      const indexResult =
        sidecarState.status === 'not_installed'
          ? null
          : {
              totalImages: 4,
              indexedCount: 1,
              skippedCount: 3,
              removedCount: 0,
              elapsedMs: 15,
              targets: [
                {
                  id: 'polar-bears',
                  name: 'polar-bears',
                  imageCount: 2,
                  swatchCount: 1,
                  images: [
                    {
                      id: 'polar-bears/full.png',
                      relativePath: 'polar-bears/full.png',
                      isSwatch: false,
                      masked: true,
                    },
                    {
                      id: 'polar-bears/fabric-swatch.jpg',
                      relativePath: 'polar-bears/fabric-swatch.jpg',
                      isSwatch: true,
                      masked: false,
                    },
                  ],
                },
                {
                  id: 'red-stripes',
                  name: 'red-stripes',
                  imageCount: 1,
                  swatchCount: 1,
                  images: [
                    {
                      id: 'red-stripes/swatch.png',
                      relativePath: 'red-stripes/swatch.png',
                      isSwatch: true,
                      masked: false,
                    },
                  ],
                },
              ],
            };
      return new Response(
        JSON.stringify({
          ...targetsState,
          indexResult,
          sidecarStatus: sidecarState,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }

    return new Response(JSON.stringify({ error: `Unhandled ${method} ${url}` }), { status: 404 });
  });

  return { fetchMock, calls, getSettings: () => settingsState };
}

describe('Visual Matching tab, Reference Target gallery, and Settings configuration', () => {
  it('navigates to the 4th Visual Matching tab, renders Reference Targets with swatch indicators, toggles active selection, and rescans folder', async () => {
    const user = userEvent.setup();
    const { fetchMock, getSettings } = createWorkbenchFetchMock();

    render(<App fetchImpl={fetchMock} />);

    const nav = screen.getByRole('navigation', { name: 'Primary' });
    const visualTab = within(nav).getByRole('button', { name: /visual matching/i });
    await user.click(visualTab);

    expect(visualTab).toHaveAttribute('aria-current', 'page');

    // Gallery renders Reference Targets and thumbnails
    const polarCard = await screen.findByTestId('reference-target-polar-bears');
    expect(within(polarCard).getByText('polar-bears')).toBeInTheDocument();
    expect(within(polarCard).getByText(/2 images/i)).toBeInTheDocument();
    expect(within(polarCard).getByText(/1 swatch/i)).toBeInTheDocument();

    const imgs = within(polarCard).getAllByRole('img');
    expect(imgs).toHaveLength(2);
    expect(imgs[0]).toHaveAttribute(
      'src',
      '/api/visual/reference-image?path=polar-bears%2Ffull.png',
    );
    expect(imgs[1]).toHaveAttribute(
      'src',
      '/api/visual/reference-image?path=polar-bears%2Ffabric-swatch.jpg',
    );

    const shuttleCard = screen.getByTestId('reference-target-space_shuttles.png');
    expect(within(shuttleCard).getByText('space_shuttles')).toBeInTheDocument();

    // Unchecking space_shuttles persists activeReferenceTargetIds = ['polar-bears']
    const shuttleCheckbox = within(shuttleCard).getByRole('checkbox');
    expect(shuttleCheckbox).toBeChecked();
    await user.click(shuttleCheckbox);

    await waitFor(() => {
      expect(getSettings().settings.activeReferenceTargetIds).toEqual(['polar-bears']);
    });
    expect(shuttleCheckbox).not.toBeChecked();

    // Pre-index labels show Auto-mask and Swatch
    expect(within(polarCard).getByText('Auto-mask')).toBeInTheDocument();
    expect(within(polarCard).getByText('Swatch')).toBeInTheDocument();

    // Rescan folder fetches POST /api/visual/rescan and renders new target + indexing feedback + post-index masked status
    const rescanBtn = screen.getByRole('button', { name: /rescan folder/i });
    await user.click(rescanBtn);

    const stripesCard = await screen.findByTestId('reference-target-red-stripes');
    expect(within(stripesCard).getByText('red-stripes')).toBeInTheDocument();
    expect(await screen.findByText(/indexed 1, skipped 3/i)).toBeInTheDocument();
    expect(within(polarCard).getByText('Masked')).toBeInTheDocument();
    expect(within(polarCard).getByText('Unmasked (swatch)')).toBeInTheDocument();
    expect(within(stripesCard).getByText('Unmasked (swatch)')).toBeInTheDocument();
  });

  it('displays live sidecar/GPU status badge in Visual Matching tab', async () => {
    const { fetchMock } = createWorkbenchFetchMock('ready');
    render(<App fetchImpl={fetchMock} initialView="visual_matching" />);

    expect(await screen.findByText(/Ready — RTX 5070 Ti/i)).toBeInTheDocument();
  });

  it('configures and saves referenceImagesDir, idle timeout, and sidecar lifecycle controls in Settings', async () => {
    const user = userEvent.setup();
    const { fetchMock, getSettings, calls } = createWorkbenchFetchMock('idle');

    render(<App fetchImpl={fetchMock} initialView="settings" />);

    const dirInput = await screen.findByLabelText(/reference images directory/i);
    await user.clear(dirInput);
    await user.type(dirInput, 'D:\\MyPrints\\Refs');

    const timeoutInput = screen.getByLabelText(/idle unload timeout/i);
    await user.clear(timeoutInput);
    await user.type(timeoutInput, '30');

    const saveDirBtn = screen.getByRole('button', { name: /save visual settings/i });
    await user.click(saveDirBtn);

    await waitFor(() => {
      expect(getSettings().settings.referenceImagesDir).toBe('D:\\MyPrints\\Refs');
      expect(getSettings().settings.visualSidecarIdleTimeoutMinutes).toBe(30);
    });

    // Live sidecar status starts Idle, Start sidecar transitions to Ready — RTX 5070 Ti
    expect(screen.getByText(/^Idle$/i)).toBeInTheDocument();
    const startBtn = screen.getByRole('button', { name: /start sidecar/i });
    await user.click(startBtn);

    expect(await screen.findByText(/Ready — RTX 5070 Ti/i)).toBeInTheDocument();

    // Rebuild Reference Index
    const rebuildBtn = screen.getByRole('button', { name: /rebuild reference index/i });
    await user.click(rebuildBtn);
    await waitFor(() => {
      expect(calls.some((c) => c.url === '/api/visual/index/rebuild' && c.method === 'POST')).toBe(
        true,
      );
    });
    expect(await screen.findByText(/Rebuilt Reference Index/i)).toBeInTheDocument();

    // Stop sidecar transitions back to Idle
    const stopBtn = screen.getByRole('button', { name: /stop sidecar/i });
    await user.click(stopBtn);
    expect(await screen.findByText(/^Idle$/i)).toBeInTheDocument();
  });

  it('configures, clamps, persists, and propagates defaultVisualMatchThreshold to SearchView', async () => {
    const user = userEvent.setup();
    const { fetchMock: baseFetch, getSettings } = createWorkbenchFetchMock('idle');

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/searches/stream') {
        return createSseResponse([
          {
            event: 'run_started',
            data: {
              searchRunId: 'run-thresh',
              diagnostics: {},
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
          {
            event: 'listings_batch',
            data: {
              searchRunId: 'run-thresh',
              marketplace: 'ebay',
              listings: [
                {
                  marketplace: 'ebay',
                  marketplaceListingId: 't-1',
                  url: 'https://example.com/item/t-1',
                  title: 'Polar Bear Fleece',
                  price: 25,
                  shippingPrice: 0,
                  shippingType: 'free',
                  listingFormat: 'fixed_price',
                  bidCount: null,
                  buyNowPrice: null,
                  thumbnailUrl: 'https://images.example.com/t-1.jpg',
                  conditionLabel: 'Good',
                  locationLabel: null,
                  listedAt: '2026-12-01T00:00:00Z',
                  adapterRank: 0,
                  visualMatch: {
                    score: 0.8,
                    patchScore: 0.82,
                    colorScore: 0.74,
                    targetId: 'polar-bears',
                    targetName: 'polar-bears',
                    referenceImageId: 'polar-bears/full.png',
                    referenceImageRelativePath: 'polar-bears/full.png',
                    matchedPhotoUrl: 'https://images.example.com/t-1.jpg',
                    matchedPhotoIndex: 0,
                  },
                },
              ],
              hasMore: false,
            },
          },
          {
            event: 'run_complete',
            data: {
              searchRunId: 'run-thresh',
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
        ]);
      }
      return baseFetch(input, init);
    });

    render(<App fetchImpl={fetchMock} initialView="settings" />);

    const thresholdInput = await screen.findByLabelText(/default match threshold/i);
    expect(thresholdInput).toHaveValue(65);

    await user.clear(thresholdInput);
    await user.type(thresholdInput, '78');
    await user.click(screen.getByRole('button', { name: /save visual settings/i }));

    await waitFor(() => {
      expect(getSettings().settings.defaultVisualMatchThreshold).toBe(0.78);
    });

    // Switch to Search tab and verify the unadjusted Match threshold slider reflects 78%
    await user.click(screen.getByRole('button', { name: /^Search$/i }));
    await user.click(screen.getByRole('button', { name: /^Visual Match$/i }));
    await user.type(screen.getByLabelText('Search keywords'), 'fleece');
    await user.click(within(screen.getByRole('main')).getByRole('button', { name: /^Search$/i }));

    const searchSlider = await screen.findByLabelText('Match threshold');
    expect(searchSlider).toHaveValue('78');

    // Return to Settings and verify out-of-range input is clamped to 95% (0.95)
    await user.click(screen.getByRole('button', { name: /^Settings$/i }));
    const thresholdInput2 = await screen.findByLabelText(/default match threshold/i);
    await user.clear(thresholdInput2);
    await user.type(thresholdInput2, '120');
    fireEvent.submit(thresholdInput2.closest('form')!);

    await waitFor(() => {
      expect(getSettings().settings.defaultVisualMatchThreshold).toBe(0.95);
    });
    expect(thresholdInput2).toHaveValue(95);
  });

  it('displays Reference Image filename keyword guidance for swatch and texture on the Visual Matching tab', async () => {
    const user = userEvent.setup();
    const { fetchMock } = createWorkbenchFetchMock();

    render(<App fetchImpl={fetchMock} />);

    const nav = screen.getByRole('navigation', { name: 'Primary' });
    await user.click(within(nav).getByRole('button', { name: /visual matching/i }));

    const infoSection = await screen.findByRole('region', {
      name: /reference image filename/i,
    });
    expect(within(infoSection).getAllByText(/^swatch$/).length).toBeGreaterThan(0);
    expect(within(infoSection).getByText(/labeled and processed as swatches/i)).toBeInTheDocument();
    expect(within(infoSection).getAllByText(/^texture$/).length).toBeGreaterThan(0);
    expect(within(infoSection).getByText(/^textures$/)).toBeInTheDocument();
    expect(within(infoSection).getByText(/labeled and processed as textures/i)).toBeInTheDocument();
  });

  it('displays texture count pill and Texture badge on *texture* Reference Images, including alongside Swatch', async () => {
    const user = userEvent.setup();
    const { fetchMock: baseFetch } = createWorkbenchFetchMock();
    const customTargets: VisualTargetsResponse = {
      referenceImagesDir: null,
      resolvedReferenceImagesDir: 'C:\\workspace\\reference_images',
      exists: true,
      activeReferenceTargetIds: null,
      targets: [
        {
          id: 'plaid-prints',
          name: 'plaid-prints',
          kind: 'directory',
          imageCount: 2,
          swatchCount: 1,
          textureCount: 2,
          images: [
            {
              id: 'plaid-prints/plaid-texture.jpg',
              filename: 'plaid-texture.jpg',
              relativePath: 'plaid-prints/plaid-texture.jpg',
              isSwatch: false,
              isTexture: true,
              masked: false,
            },
            {
              id: 'plaid-prints/swatch-textures.png',
              filename: 'swatch-textures.png',
              relativePath: 'plaid-prints/swatch-textures.png',
              isSwatch: true,
              isTexture: true,
              masked: false,
            },
          ],
        },
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/visual/targets' && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify(customTargets), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return baseFetch(input, init);
    });

    render(<App fetchImpl={fetchMock} />);

    const nav = screen.getByRole('navigation', { name: 'Primary' });
    await user.click(within(nav).getByRole('button', { name: /visual matching/i }));

    const plaidCard = await screen.findByTestId('reference-target-plaid-prints');
    expect(within(plaidCard).getByText(/2 textures/i)).toBeInTheDocument();
    expect(within(plaidCard).getByText(/1 swatch/i)).toBeInTheDocument();
    expect(within(plaidCard).getAllByText('Texture')).toHaveLength(2);
    expect(within(plaidCard).getByText('Auto-mask')).toBeInTheDocument();
    expect(within(plaidCard).getByText('Swatch')).toBeInTheDocument();
  });
});
