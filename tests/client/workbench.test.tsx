// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/client/App.tsx';
import { createDefaultAppSettings, type SettingsResponse } from '../../src/shared/index.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createMockSettingsResponse(overrides: Partial<SettingsResponse> = {}): SettingsResponse {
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
      facebook: { exists: true, activeContext: false },
      poshmark: { exists: false, activeContext: false },
      mercari: { exists: false, activeContext: false },
    },
    ...overrides,
  };
}

function createFetchMock(initial: SettingsResponse) {
  let state = structuredClone(initial);
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });

    if (url === '/api/settings' && method === 'GET') {
      return new Response(JSON.stringify(state), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/settings' && method === 'PUT') {
      if (body?.settings) {
        state = {
          ...state,
          settings: {
            ...state.settings,
            ...body.settings,
          },
        };
      }
      if (body?.ebay) {
        const nextId = body.ebay.clientId ?? body.ebay.client_id ?? state.ebay.clientId;
        const nextSecret = body.ebay.clientSecret ?? body.ebay.client_secret;
        state = {
          ...state,
          ebay: {
            configured: Boolean(nextId && (nextSecret || state.ebay.clientSecretMasked)),
            origin: 'file',
            clientId: nextId,
            clientSecretMasked: nextSecret
              ? `••••••••${String(nextSecret).slice(-4)}`
              : state.ebay.clientSecretMasked,
          },
        };
      }
      return new Response(JSON.stringify(state), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/settings/ebay/verify' && method === 'POST') {
      return new Response(JSON.stringify({ valid: true, origin: state.ebay.origin }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/browser/poshmark/open-session' && method === 'POST') {
      state = {
        ...state,
        browserProfiles: {
          ...state.browserProfiles,
          poshmark: { exists: true, activeContext: true },
        },
      };
      return new Response(JSON.stringify({ ok: true, marketplace: 'poshmark' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/browser/facebook/reset-profile' && method === 'POST') {
      state = {
        ...state,
        browserProfiles: {
          ...state.browserProfiles,
          facebook: { exists: false, activeContext: false },
        },
      };
      return new Response(JSON.stringify({ reset: true, marketplace: 'facebook', ...state }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url === '/api/system/shutdown' && method === 'POST') {
      return new Response(JSON.stringify({ ok: true, shuttingDown: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  });

  return { fetchMock, calls };
}

describe('Workbench Sidebar and Settings UI', () => {
  it('renders Variant A Workbench Sidebar with Search, Watchlist, Settings nav and Search placeholders', async () => {
    const { fetchMock } = createFetchMock(createMockSettingsResponse());
    render(<App fetchImpl={fetchMock} />);

    const nav = screen.getByRole('navigation', { name: /primary/i });
    expect(within(nav).getByRole('button', { name: /^Search$/i })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(nav).getByRole('button', { name: /Watchlist/i })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: /Settings/i })).toBeInTheDocument();

    expect(screen.getByRole('region', { name: /Saved Searches/i })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: /Unified Filters/i })).toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveTextContent(/Search Workbench/i);

    await userEvent.click(within(nav).getByRole('button', { name: /Watchlist/i }));
    expect(within(nav).getByRole('button', { name: /Watchlist/i })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('heading', { name: /Watchlist/i })).toBeInTheDocument();
  });

  it('loads Settings, updates browser channel, ZIP/radius, Home Facebook City Slug, Facebook City Hubs, and eBay credentials', async () => {
    const { fetchMock, calls } = createFetchMock(createMockSettingsResponse());
    render(<App fetchImpl={fetchMock} />);

    await userEvent.click(screen.getByRole('button', { name: /^Settings$/i }));

    await waitFor(() => {
      expect(
        screen.getByText('C:\\Users\\test\\AppData\\Local\\unified-marketplace-search'),
      ).toBeInTheDocument();
    });

    expect(screen.getByText('••••••••a9f2')).toBeInTheDocument();

    const channelSelect = screen.getByLabelText(/Browser channel/i);
    await userEvent.selectOptions(channelSelect, 'msedge');

    const zipInput = screen.getByLabelText(/Home ZIP \/ Postal Code/i);
    await userEvent.clear(zipInput);
    await userEvent.type(zipInput, '98101');

    const radiusInput = screen.getByLabelText(/Default Local Pickup Radius/i);
    await userEvent.clear(radiusInput);
    await userEvent.type(radiusInput, '25');

    const homeCityInput = screen.getByLabelText(/Home Facebook City Slug/i);
    await userEvent.clear(homeCityInput);
    await userEvent.type(homeCityInput, 'seattle');

    await userEvent.click(screen.getByRole('button', { name: /Save defaults/i }));

    await waitFor(() => {
      const putCall = calls.find((c) => c.url === '/api/settings' && c.method === 'PUT');
      expect(putCall).toBeDefined();
      expect(putCall?.body).toMatchObject({
        settings: {
          browserChannel: 'msedge',
          homePostalCode: '98101',
          defaultLocalPickupRadiusMiles: 25,
          homeFacebookCitySlug: 'seattle',
        },
      });
    });

    // Toggle a Facebook City Hub (disable Seattle) and save hubs
    const seattleToggle = screen.getByRole('checkbox', { name: /Enable Seattle, WA/i });
    await userEvent.click(seattleToggle);
    await userEvent.click(screen.getByRole('button', { name: /Save hubs/i }));

    await waitFor(() => {
      const hubPut = calls.filter((c) => c.url === '/api/settings' && c.method === 'PUT').at(-1);
      const savedHubs = (
        hubPut?.body as {
          settings: { facebookCityHubs: Array<{ slug: string; enabled: boolean }> };
        }
      ).settings.facebookCityHubs;
      expect(savedHubs.find((h) => h.slug === 'seattle')?.enabled).toBe(false);
    });

    // Replace eBay secret
    await userEvent.click(screen.getByRole('button', { name: /Replace secret/i }));
    const secretInput = screen.getByLabelText(/eBay Client Secret/i);
    await userEvent.type(secretInput, 'new-ebay-secret-7788');
    await userEvent.click(screen.getByRole('button', { name: /Save eBay credentials/i }));

    await waitFor(() => {
      expect(screen.getByText('••••••••7788')).toBeInTheDocument();
    });
  });

  it('confirms browser profile reset in a <dialog> and triggers Stop server shutdown', async () => {
    const { fetchMock, calls } = createFetchMock(createMockSettingsResponse());
    render(<App fetchImpl={fetchMock} />);

    await userEvent.click(screen.getByRole('button', { name: /^Settings$/i }));

    await waitFor(() => {
      expect(screen.getByText(/Browser Sessions & Profiles/i)).toBeInTheDocument();
    });

    const poshRow = screen.getByTestId('profile-row-poshmark');
    await userEvent.click(within(poshRow).getByRole('button', { name: /Open browser session/i }));

    await waitFor(() => {
      expect(
        calls.some((c) => c.url === '/api/browser/poshmark/open-session' && c.method === 'POST'),
      ).toBe(true);
      expect(within(poshRow).getByText(/Active browser session/i)).toBeInTheDocument();
    });

    const fbRow = screen.getByTestId('profile-row-facebook');
    await userEvent.click(within(fbRow).getByRole('button', { name: /Reset profile/i }));

    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: /Confirm reset/i }));

    await waitFor(() => {
      expect(
        calls.some((c) => c.url === '/api/browser/facebook/reset-profile' && c.method === 'POST'),
      ).toBe(true);
    });

    await userEvent.click(screen.getByRole('button', { name: /Stop server/i }));

    await waitFor(() => {
      expect(calls.some((c) => c.url === '/api/system/shutdown' && c.method === 'POST')).toBe(true);
      expect(screen.getByRole('status')).toHaveTextContent(/Server stopped cleanly/i);
    });
  });

  it('renders the 4-column Automatic Retries panel, disables inputs when unchecked, resets defaults, and saves', async () => {
    const { fetchMock, calls } = createFetchMock(createMockSettingsResponse());
    render(<App fetchImpl={fetchMock} />);

    await userEvent.click(screen.getByRole('button', { name: /^Settings$/i }));
    await waitFor(() => {
      expect(screen.getByText(/Automatic Retries/i)).toBeInTheDocument();
    });

    const mercariCard = screen.getByTestId('retry-card-mercari');
    const mercariToggle = within(mercariCard).getByLabelText(
      /Enable automatic retries for Mercari US/i,
    );
    const mercariCount = within(mercariCard).getByLabelText(/Mercari US retry count/i);
    const mercariWait = within(mercariCard).getByLabelText(/Mercari US retry wait seconds/i);

    expect(mercariToggle).toBeChecked();
    expect(mercariCount).toHaveValue(1);
    expect(mercariWait).toHaveValue(2);

    // Edit Mercari retries and wait
    await userEvent.clear(mercariCount);
    await userEvent.type(mercariCount, '3');
    await userEvent.clear(mercariWait);
    await userEvent.type(mercariWait, '0.5');

    // Disable eBay retries -> its inputs become disabled
    const ebayCard = screen.getByTestId('retry-card-ebay');
    const ebayToggle = within(ebayCard).getByLabelText(/Enable automatic retries for eBay/i);
    await userEvent.click(ebayToggle);
    expect(within(ebayCard).getByLabelText(/eBay retry count/i)).toBeDisabled();
    expect(within(ebayCard).getByLabelText(/eBay retry wait seconds/i)).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: /Save retry settings/i }));

    await waitFor(() => {
      const putCall = calls.filter((c) => c.url === '/api/settings' && c.method === 'PUT').at(-1);
      const saved = (
        putCall?.body as {
          settings: {
            retrySettings: Record<
              string,
              { enabled: boolean; maxRetries: number; delaySeconds: number }
            >;
          };
        }
      ).settings.retrySettings;
      expect(saved.mercari).toEqual({ enabled: true, maxRetries: 3, delaySeconds: 0.5 });
      expect(saved.ebay?.enabled).toBe(false);
    });

    // Reset defaults restores 1 / 2s / enabled
    await userEvent.click(screen.getByRole('button', { name: /Reset defaults/i }));
    expect(mercariCount).toHaveValue(1);
    expect(mercariWait).toHaveValue(2);
    expect(ebayToggle).toBeChecked();
  });

  it('renders the Facebook City Hub cooldown dropdown before Open browser session and saves on change', async () => {
    const { fetchMock, calls } = createFetchMock(createMockSettingsResponse());
    render(<App fetchImpl={fetchMock} />);

    await userEvent.click(screen.getByRole('button', { name: /^Settings$/i }));
    await waitFor(() => {
      expect(screen.getByText(/Browser Sessions & Profiles/i)).toBeInTheDocument();
    });

    const fbRow = screen.getByTestId('profile-row-facebook');
    const cooldownSelect = within(fbRow).getByLabelText(/Hub sweep speed/i);
    const openBtn = within(fbRow).getByRole('button', { name: /Open browser session/i });

    expect(cooldownSelect).toHaveValue('conservative');
    expect(Array.from(cooldownSelect.querySelectorAll('option')).map((o) => o.textContent)).toEqual(
      ['Conservative (3–5s)', 'Balanced (1.5–3s)', 'Fast (1–2.5s)'],
    );
    expect(
      Boolean(cooldownSelect.compareDocumentPosition(openBtn) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Other Marketplace cards should not render the Facebook cooldown dropdown
    expect(
      within(screen.getByTestId('profile-row-poshmark')).queryByLabelText(/Hub sweep speed/i),
    ).toBeNull();

    await userEvent.selectOptions(cooldownSelect, 'balanced');

    await waitFor(() => {
      const putCall = calls.filter((c) => c.url === '/api/settings' && c.method === 'PUT').at(-1);
      expect(putCall?.body).toEqual({
        settings: { facebookCooldownProfile: 'balanced' },
      });
      expect(cooldownSelect).toHaveValue('balanced');
    });
  });

  it('reverts Facebook City Hub sweep speed on HTTP or network error and preserves unsaved edits on success', async () => {
    const baseSettings = createMockSettingsResponse();
    let mode: 'http-error' | 'network-error' | 'ok' = 'http-error';
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url === '/api/settings' && method === 'GET') {
        return new Response(JSON.stringify(baseSettings), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/settings' && method === 'PUT') {
        if (mode === 'http-error') {
          return new Response(JSON.stringify({ error: 'Disk full' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (mode === 'network-error') {
          throw new Error('Network down');
        }
        const body = JSON.parse(String(init?.body)) as {
          settings: { facebookCooldownProfile: 'conservative' | 'balanced' | 'fast' };
        };
        return new Response(
          JSON.stringify({
            ...baseSettings,
            settings: {
              ...baseSettings.settings,
              facebookCooldownProfile: body.settings.facebookCooldownProfile,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    render(<App fetchImpl={fetchMock} />);
    await userEvent.click(screen.getByRole('button', { name: /^Settings$/i }));
    await waitFor(() => {
      expect(screen.getByText(/Browser Sessions & Profiles/i)).toBeInTheDocument();
    });

    const fbRow = screen.getByTestId('profile-row-facebook');
    const cooldownSelect = within(fbRow).getByLabelText(/Hub sweep speed/i);
    expect(cooldownSelect).toHaveValue('conservative');

    // (a1) HTTP 500 error reverts selection and surfaces error
    await userEvent.selectOptions(cooldownSelect, 'fast');
    await waitFor(() => {
      expect(cooldownSelect).toHaveValue('conservative');
      expect(screen.getByText('Disk full')).toBeInTheDocument();
    });

    // (a2) Network throw reverts selection and surfaces error without unhandled rejection
    mode = 'network-error';
    await userEvent.selectOptions(cooldownSelect, 'balanced');
    await waitFor(() => {
      expect(cooldownSelect).toHaveValue('conservative');
      expect(screen.getByText('Network down')).toBeInTheDocument();
    });

    // (b) Preserves unsaved edits in another Settings field on success
    mode = 'ok';
    const zipInput = screen.getByLabelText(/Home ZIP \/ Postal Code/i);
    await userEvent.clear(zipInput);
    await userEvent.type(zipInput, '90210');

    await userEvent.selectOptions(cooldownSelect, 'balanced');
    await waitFor(() => {
      expect(cooldownSelect).toHaveValue('balanced');
      expect(screen.getByText(/Saved Facebook City Hub sweep speed profile/i)).toBeInTheDocument();
    });
    expect(zipInput).toHaveValue('90210');
  });

  it('places all Settings save buttons in bottom-right footer containers of their respective panels', async () => {
    const { fetchMock } = createFetchMock(createMockSettingsResponse());
    render(<App fetchImpl={fetchMock} initialView="settings" />);

    const saveButtonNames = [
      /Save eBay credentials/i,
      /Save defaults/i,
      /Save hubs/i,
      /Save retry settings/i,
      /Save visual settings/i,
    ];

    for (const pattern of saveButtonNames) {
      const btn = await screen.findByRole('button', { name: pattern });
      const footer = btn.parentElement;
      const section = btn.closest('section');

      expect(footer).not.toBeNull();
      expect(section).not.toBeNull();
      expect(footer?.className).toContain('justify-end');
      // Save button is the rightmost button in its footer
      const buttonsInFooter = Array.from(footer?.querySelectorAll('button') ?? []);
      expect(buttonsInFooter.at(-1)).toBe(btn);
      // Footer is at the bottom of its section (either last child of section or last child of the form at the bottom of section)
      const isLastInSection =
        section?.lastElementChild === footer ||
        (section?.lastElementChild?.tagName === 'FORM' &&
          section.lastElementChild.lastElementChild === footer);
      expect(isLastInSection).toBe(true);
    }
  });
});
