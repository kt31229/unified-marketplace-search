// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SearchView } from '../../src/client/components/SearchView.tsx';
import type { FetchLike } from '../../src/client/components/SettingsView.tsx';
import { createDefaultUnifiedFilter } from '../../src/shared/index.ts';
import {
  createSseResponse,
  encodeSseEvent,
  makeDiagnostics,
  makeListing as makeFixtureListing,
  makeStatuses,
} from './helpers/search-fixtures.ts';

const originalIntersectionObserver = window.IntersectionObserver;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (originalIntersectionObserver === undefined) {
    delete (window as unknown as Record<string, unknown>).IntersectionObserver;
  } else {
    window.IntersectionObserver = originalIntersectionObserver;
  }
});

interface MockObserverController {
  trigger: (isIntersecting: boolean) => void;
  observedTargets: () => Element[];
}

function installMockIntersectionObserver(): MockObserverController {
  const callbacks = new Map<Element, IntersectionObserverCallback>();
  const observerInstances = new Map<Element, IntersectionObserver>();

  class MockIntersectionObserver implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin = '';
    readonly thresholds = [0];
    private readonly cb: IntersectionObserverCallback;

    constructor(cb: IntersectionObserverCallback) {
      this.cb = cb;
    }

    observe = (target: Element) => {
      callbacks.set(target, this.cb);
      observerInstances.set(target, this);
    };

    unobserve = (target: Element) => {
      callbacks.delete(target);
      observerInstances.delete(target);
    };

    disconnect = () => {
      for (const [target, inst] of observerInstances.entries()) {
        if (inst === this) {
          callbacks.delete(target);
          observerInstances.delete(target);
        }
      }
    };

    takeRecords = () => [];
  }

  window.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;

  return {
    trigger(isIntersecting: boolean) {
      act(() => {
        for (const [target, cb] of callbacks.entries()) {
          const inst = observerInstances.get(target);
          if (inst) {
            cb(
              [
                {
                  target,
                  isIntersecting,
                  intersectionRatio: isIntersecting ? 1 : 0,
                } as IntersectionObserverEntry,
              ],
              inst,
            );
          }
        }
      });
    },
    observedTargets() {
      return [...callbacks.keys()];
    },
  };
}

function makeListing(id: string, title: string) {
  return makeFixtureListing('ebay', id, { title });
}

function renderSearchView(fetchImpl: FetchLike) {
  return render(
    <SearchView
      fetchImpl={fetchImpl}
      unifiedFilters={createDefaultUnifiedFilter()}
      keywords="patagonia fleece"
      onKeywordsChange={vi.fn()}
      enabledMarketplaces={['ebay']}
      onEnabledMarketplacesChange={vi.fn()}
      sortOrder="relevance"
      onSortOrderChange={vi.fn()}
      pendingRunRequest={null}
    />,
  );
}

describe('Floating Load more button', () => {
  it('shows the floating Load more pill when hasMore is true and the footer is out of view, and hides it when the footer enters view', async () => {
    const observer = installMockIntersectionObserver();
    const fetchImpl: FetchLike = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/searches/stream') {
        return createSseResponse([
          {
            event: 'run_started',
            data: {
              searchRunId: 'run-1',
              diagnostics: makeDiagnostics(['ebay']),
              statuses: makeStatuses(['ebay']),
            },
          },
          {
            event: 'listings_batch',
            data: {
              searchRunId: 'run-1',
              marketplace: 'ebay',
              listings: [makeListing('e1', 'Patagonia Synchilla')],
              hasMore: true,
            },
          },
          {
            event: 'run_complete',
            data: { searchRunId: 'run-1', statuses: makeStatuses(['ebay']) },
          },
        ]);
      }
      return new Response('{}', { status: 404 });
    });

    renderSearchView(fetchImpl);
    await userEvent.click(screen.getByRole('button', { name: /^Search$/i }));

    await waitFor(() => {
      expect(screen.getByText('Patagonia Synchilla')).toBeInTheDocument();
    });
    expect(observer.observedTargets().length).toBeGreaterThan(0);

    // Footer in view -> only footer button is present
    observer.trigger(true);
    expect(screen.getAllByRole('button', { name: /Load more Listings/i })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /Load more Listings/i })).toHaveTextContent(
      'Load more Listings',
    );

    // Footer scrolls out of view -> floating "Load more" pill appears
    observer.trigger(false);
    const buttons = screen.getAllByRole('button', { name: /Load more Listings/i });
    expect(buttons).toHaveLength(2);
    expect(buttons.some((btn) => btn.textContent === 'Load more')).toBe(true);

    // Footer scrolls back into view -> floating button disappears
    observer.trigger(true);
    expect(screen.getAllByRole('button', { name: /Load more Listings/i })).toHaveLength(1);
  });

  it('stays hidden when hasMore is false for all Marketplaces even if the footer is out of view', async () => {
    const observer = installMockIntersectionObserver();
    const fetchImpl: FetchLike = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/searches/stream') {
        return createSseResponse([
          {
            event: 'run_started',
            data: {
              searchRunId: 'run-1',
              diagnostics: makeDiagnostics(['ebay']),
              statuses: makeStatuses(['ebay']),
            },
          },
          {
            event: 'listings_batch',
            data: {
              searchRunId: 'run-1',
              marketplace: 'ebay',
              listings: [makeListing('e1', 'Patagonia Bag')],
              hasMore: false,
            },
          },
          {
            event: 'run_complete',
            data: { searchRunId: 'run-1', statuses: makeStatuses(['ebay']) },
          },
        ]);
      }
      return new Response('{}', { status: 404 });
    });

    renderSearchView(fetchImpl);
    await userEvent.click(screen.getByRole('button', { name: /^Search$/i }));

    await waitFor(() => {
      expect(screen.getByText('Patagonia Bag')).toBeInTheDocument();
    });

    observer.trigger(false);
    expect(screen.queryByRole('button', { name: /Load more Listings/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /No more Listings/i })).toBeDisabled();
  });

  it('stays hidden while the initial search stream is still in progress', async () => {
    const observer = installMockIntersectionObserver();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const fetchImpl: FetchLike = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/searches/stream') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(
              encodeSseEvent({
                event: 'run_started',
                data: {
                  searchRunId: 'run-1',
                  diagnostics: makeDiagnostics(['ebay']),
                  statuses: makeStatuses(['ebay'], {
                    ebay: { runStatus: 'running', loadedCount: 0 },
                  }),
                },
              }),
            );
            controller.enqueue(
              encodeSseEvent({
                event: 'listings_batch',
                data: {
                  searchRunId: 'run-1',
                  marketplace: 'ebay',
                  listings: [makeListing('e1', 'Patagonia Cap')],
                  hasMore: true,
                },
              }),
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    renderSearchView(fetchImpl);
    await userEvent.click(screen.getByRole('button', { name: /^Search$/i }));

    await waitFor(() => {
      expect(screen.getByText('Patagonia Cap')).toBeInTheDocument();
    });

    observer.trigger(false);
    // Only the disabled footer button exists while streaming
    expect(screen.getAllByRole('button', { name: /Load more Listings/i })).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Load more Listings/i })).toHaveTextContent(
      'Load more Listings',
    );

    act(() => {
      streamController?.enqueue(
        encodeSseEvent({
          event: 'run_complete',
          data: { searchRunId: 'run-1', statuses: makeStatuses(['ebay']) },
        }),
      );
      streamController?.close();
    });

    await waitFor(() => {
      const buttons = screen.getAllByRole('button', { name: /Load more Listings/i });
      expect(buttons).toHaveLength(2);
      expect(buttons.some((btn) => btn.textContent === 'Load more')).toBe(true);
    });
  });

  it('triggers load-more, shows disabled Loading more... while in flight, merges Listings, and hides when hasMore becomes false', async () => {
    const observer = installMockIntersectionObserver();
    let resolveLoadMore!: (response: Response) => void;
    const loadMoreCalls: Array<{ url: string; method?: string }> = [];

    const fetchImpl: FetchLike = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/searches/stream') {
        return createSseResponse([
          {
            event: 'run_started',
            data: {
              searchRunId: 'run-1',
              diagnostics: makeDiagnostics(['ebay']),
              statuses: makeStatuses(['ebay'], { ebay: { runStatus: 'running', loadedCount: 0 } }),
            },
          },
          {
            event: 'listings_batch',
            data: {
              searchRunId: 'run-1',
              marketplace: 'ebay',
              listings: [makeListing('e1', 'Patagonia R1')],
              hasMore: true,
            },
          },
          {
            event: 'run_complete',
            data: { searchRunId: 'run-1', statuses: makeStatuses(['ebay']) },
          },
        ]);
      }
      if (url === '/api/searches/run-1/load-more') {
        loadMoreCalls.push({ url, method: init?.method });
        return await new Promise<Response>((resolve) => {
          resolveLoadMore = resolve;
        });
      }
      return new Response('{}', { status: 404 });
    });

    renderSearchView(fetchImpl);
    await userEvent.click(screen.getByRole('button', { name: /^Search$/i }));

    await waitFor(() => {
      expect(screen.getByText('Patagonia R1')).toBeInTheDocument();
    });

    observer.trigger(false);
    const floatingBtn = screen
      .getAllByRole('button', { name: /Load more Listings/i })
      .find((btn) => btn.textContent === 'Load more');
    expect(floatingBtn).toBeDefined();

    await userEvent.click(floatingBtn!);

    expect(loadMoreCalls).toEqual([{ url: '/api/searches/run-1/load-more', method: 'POST' }]);
    const loadingBtn = screen.getByRole('button', { name: /Loading more Listings/i });
    expect(loadingBtn).toBeDisabled();
    expect(loadingBtn).toHaveTextContent('Loading more...');

    act(() => {
      resolveLoadMore(
        createSseResponse([
          {
            event: 'listings_batch',
            data: {
              searchRunId: 'run-1',
              marketplace: 'ebay',
              listings: [makeListing('e2', 'Patagonia Nano Puff')],
              hasMore: false,
            },
          },
          {
            event: 'run_complete',
            data: {
              searchRunId: 'run-1',
              statuses: makeStatuses(['ebay'], { ebay: { loadedCount: 2 } }),
            },
          },
        ]),
      );
    });

    await waitFor(() => {
      expect(screen.getByText('Patagonia Nano Puff')).toBeInTheDocument();
    });

    expect(screen.queryByRole('button', { name: /Load more Listings/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Loading more Listings/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /No more Listings/i })).toBeDisabled();
  });

  it('moves focus to the footer Load more Listings button when the floating button hides while focused', async () => {
    const observer = installMockIntersectionObserver();
    const fetchImpl: FetchLike = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/searches/stream') {
        return createSseResponse([
          {
            event: 'run_started',
            data: {
              searchRunId: 'run-1',
              diagnostics: makeDiagnostics(['ebay']),
              statuses: makeStatuses(['ebay'], { ebay: { runStatus: 'running', loadedCount: 0 } }),
            },
          },
          {
            event: 'listings_batch',
            data: {
              searchRunId: 'run-1',
              marketplace: 'ebay',
              listings: [makeListing('e1', 'Patagonia Torrentshell')],
              hasMore: true,
            },
          },
          {
            event: 'run_complete',
            data: { searchRunId: 'run-1', statuses: makeStatuses(['ebay']) },
          },
        ]);
      }
      return new Response('{}', { status: 404 });
    });

    renderSearchView(fetchImpl);
    await userEvent.click(screen.getByRole('button', { name: /^Search$/i }));

    await waitFor(() => {
      expect(screen.getByText('Patagonia Torrentshell')).toBeInTheDocument();
    });

    observer.trigger(false);
    const buttons = screen.getAllByRole('button', { name: /Load more Listings/i });
    const footerBtn = buttons.find((btn) => btn.textContent === 'Load more Listings');
    const floatingBtn = buttons.find((btn) => btn.textContent === 'Load more');
    expect(footerBtn).toBeDefined();
    expect(floatingBtn).toBeDefined();

    act(() => {
      floatingBtn!.focus();
    });
    expect(document.activeElement).toBe(floatingBtn);

    observer.trigger(true);

    expect(screen.getAllByRole('button', { name: /Load more Listings/i })).toHaveLength(1);
    expect(document.activeElement).toBe(footerBtn);
  });
});
