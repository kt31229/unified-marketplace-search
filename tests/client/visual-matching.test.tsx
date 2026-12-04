// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/client/App.tsx';
import {
  createDefaultAppSettings,
  type SettingsResponse,
  type VisualTargetsResponse,
} from '../../src/shared/index.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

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

function createWorkbenchFetchMock() {
  let settingsState = createMockSettingsResponse();
  let targetsState = createInitialVisualTargets();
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
      return new Response(JSON.stringify(targetsState), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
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

    // Rescan folder fetches POST /api/visual/rescan and renders new target
    const rescanBtn = screen.getByRole('button', { name: /rescan folder/i });
    await user.click(rescanBtn);

    const stripesCard = await screen.findByTestId('reference-target-red-stripes');
    expect(within(stripesCard).getByText('red-stripes')).toBeInTheDocument();
  });

  it('configures and saves referenceImagesDir in Settings', async () => {
    const user = userEvent.setup();
    const { fetchMock, getSettings } = createWorkbenchFetchMock();

    render(<App fetchImpl={fetchMock} initialView="settings" />);

    const dirInput = await screen.findByLabelText(/reference images directory/i);
    await user.clear(dirInput);
    await user.type(dirInput, 'D:\\MyPrints\\Refs');

    const saveDirBtn = screen.getByRole('button', { name: /save reference folder/i });
    await user.click(saveDirBtn);

    await waitFor(() => {
      expect(getSettings().settings.referenceImagesDir).toBe('D:\\MyPrints\\Refs');
    });
  });
});
