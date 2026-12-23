import { type CSSProperties, useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  isVisualMatchAtOrAboveThreshold,
  type Listing,
  MARKETPLACE_LABELS,
  type VisualMatch,
} from '../../shared/index.ts';

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function buildReferenceImageUrl(relativePath: string): string {
  return `/api/visual/reference-image?path=${encodeURIComponent(relativePath)}`;
}

function supportsBlockStartAnchor(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('position-area', 'block-start')
  );
}

function VisualScorePill({
  visualMatch,
  threshold,
  onCompare,
}: {
  visualMatch: VisualMatch;
  threshold: number;
  onCompare: () => void;
}) {
  const tooltipId = useId();
  const anchorName = `--visual-pill-${tooltipId.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [hintOpen, setHintOpen] = useState(false);

  const scorePct = Math.round(visualMatch.score * 100);
  const isMatch = isVisualMatchAtOrAboveThreshold(visualMatch.score, threshold);

  const syncFallbackPosition = useCallback(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover || supportsBlockStartAnchor()) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const popoverWidth = popover.offsetWidth || 200;
    const popoverHeight = popover.offsetHeight || 66;
    const flipBelow = rect.top < popoverHeight + 14;
    popover.style.top = flipBelow
      ? `${rect.bottom + 6}px`
      : `${Math.max(8, rect.top - popoverHeight - 6)}px`;
    popover.style.left = `${Math.max(
      8,
      Math.min(rect.left + rect.width / 2 - popoverWidth / 2, window.innerWidth - popoverWidth - 8),
    )}px`;
  }, []);

  useEffect(() => {
    const el = popoverRef.current as
      | (HTMLDivElement & {
          showPopover?: () => void;
          hidePopover?: () => void;
        })
      | null;
    if (!el) {
      return;
    }
    if (hintOpen) {
      syncFallbackPosition();
      if (typeof el.showPopover === 'function') {
        try {
          el.showPopover();
        } catch {
          // Ignore if already open or unsupported
        }
      }
    } else if (typeof el.hidePopover === 'function') {
      try {
        el.hidePopover();
      } catch {
        // Ignore if already closed
      }
    }
  }, [hintOpen, syncFallbackPosition]);

  return (
    <span className="relative inline-flex items-center">
      <button
        ref={triggerRef}
        type="button"
        onClick={onCompare}
        onMouseEnter={() => setHintOpen(true)}
        onMouseLeave={() => setHintOpen(false)}
        onFocus={() => setHintOpen(true)}
        onBlur={() => setHintOpen(false)}
        aria-describedby={tooltipId}
        {...({ interestfor: tooltipId } as Record<string, string>)}
        style={{ anchorName } as CSSProperties}
        className={
          isMatch
            ? 'visual-score-pill visual-score-pill-match'
            : 'visual-score-pill visual-score-pill-muted'
        }
      >
        {scorePct}%
      </button>
      <div
        ref={popoverRef}
        id={tooltipId}
        role="tooltip"
        hidden={!hintOpen}
        {...({ popover: 'hint' } as Record<string, string>)}
        style={{ positionAnchor: anchorName } as CSSProperties}
        className={hintOpen ? 'visual-hint-popover :popover-open' : 'visual-hint-popover'}
      >
        <div className="flex items-center gap-2">
          <img
            src={buildReferenceImageUrl(visualMatch.referenceImageRelativePath)}
            alt={visualMatch.targetName}
            className="h-12 w-12 shrink-0 rounded object-cover border border-slate-200"
          />
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold text-slate-900">
              {visualMatch.targetName}
            </div>
            {visualMatch.matchedPhotoIndex > 0 && (
              <div className="text-[11px] text-slate-600">
                Photo {visualMatch.matchedPhotoIndex + 1}
              </div>
            )}
          </div>
        </div>
      </div>
    </span>
  );
}

function VisualComparisonDialog({
  listing,
  onClose,
}: {
  listing: Listing | null;
  onClose: () => void;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (listing?.visualMatch) {
      if (typeof dialog.showModal === 'function') {
        if (!dialog.open) {
          dialog.showModal();
        }
      } else {
        dialog.setAttribute('open', '');
      }
    } else if (dialog.open || dialog.hasAttribute('open')) {
      if (typeof dialog.close === 'function') {
        dialog.close();
      } else {
        dialog.removeAttribute('open');
      }
    }
  }, [listing]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || typeof HTMLDialogElement === 'undefined') {
      return;
    }
    if ('closedBy' in HTMLDialogElement.prototype) {
      return;
    }
    const handleClick = (event: MouseEvent) => {
      if (event.target !== dialog) {
        return;
      }
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) {
        onClose();
      }
    };
    dialog.addEventListener('click', handleClick);
    return () => dialog.removeEventListener('click', handleClick);
  }, [onClose]);

  if (!listing?.visualMatch) {
    return null;
  }

  const vm = listing.visualMatch;
  const totalPct = Math.round(vm.score * 100);
  const patchPct = Math.round(vm.patchScore * 100);
  const colorPct = Math.round(vm.colorScore * 100);
  const localPct = vm.localScore != null ? Math.round(vm.localScore * 100) : null;
  const localMatcherLabel = vm.localMatcher?.trim() || null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
      className="ums-dialog visual-compare-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id={titleId} className="m-0 text-base font-semibold text-slate-900">
              Visual Match: {vm.targetName}
            </h2>
            <p className="mt-0.5 mb-0 text-xs text-slate-600 line-clamp-1">{listing.title}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            Close
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5">
            <div className="text-xs font-semibold text-slate-700">
              Matched Listing Photo (Photo {vm.matchedPhotoIndex + 1})
            </div>
            <img
              src={vm.matchedPhotoUrl}
              alt={`${listing.title} (${vm.matchedPhotoIndex + 1})`}
              className="aspect-square w-full rounded-md border border-slate-200 object-cover bg-slate-50"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="text-xs font-semibold text-slate-700">
              Matched Reference Image ({vm.targetName})
            </div>
            <img
              src={buildReferenceImageUrl(vm.referenceImageRelativePath)}
              alt={`Reference ${vm.targetName}`}
              className="aspect-square w-full rounded-md border border-slate-200 object-cover bg-slate-50"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-4 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800 tabular">
          <span>
            Overall: <strong>{totalPct}%</strong>
          </span>
          <span>
            DINOv2 patch: <strong>{patchPct}%</strong>
          </span>
          <span>
            CIELAB color: <strong>{colorPct}%</strong>
          </span>
          {localPct !== null ? (
            <span>
              {localMatcherLabel ?? 'Local match'}: <strong>{localPct}%</strong>
            </span>
          ) : vm.localScore === null && localMatcherLabel ? (
            <span className="text-slate-500">{localMatcherLabel}: skipped</span>
          ) : null}
        </div>
      </div>
    </dialog>
  );
}

function formatShippingBadge(listing: Listing): { label: string; className: string } {
  switch (listing.shippingType) {
    case 'free':
      return { label: 'Free shipping', className: 'ship-badge ship-badge-free' };
    case 'known':
      return {
        label:
          listing.shippingPrice != null
            ? `+${formatUsd(listing.shippingPrice)} shipping`
            : 'Known shipping',
        className: 'ship-badge ship-badge-known',
      };
    case 'buyer_paid_unknown':
      return { label: 'Buyer pays shipping', className: 'ship-badge ship-badge-neutral' };
    case 'local_pickup_only':
      return { label: 'Local pickup only', className: 'ship-badge ship-badge-pickup' };
    default:
      return { label: 'Shipping unknown', className: 'ship-badge ship-badge-neutral' };
  }
}

export interface ListingGridProps {
  listings: readonly Listing[];
  watchlistedKeys?: ReadonlySet<string>;
  onToggleWatchlist?: (listing: Listing) => void;
  newListingKeys?: ReadonlySet<string>;
  visualThreshold?: number;
  showVisualMatch?: boolean;
}

export function ListingGrid({
  listings,
  watchlistedKeys,
  onToggleWatchlist,
  newListingKeys,
  visualThreshold = 0.65,
  showVisualMatch = true,
}: ListingGridProps) {
  const [selectedComparison, setSelectedComparison] = useState<Listing | null>(null);

  useEffect(() => {
    if (!showVisualMatch) {
      setSelectedComparison(null);
    }
  }, [showVisualMatch]);

  if (listings.length === 0) {
    return <div className="panel-box text-sm text-slate-600">No matching Listings loaded yet.</div>;
  }

  return (
    <>
      <div className="grid-a" data-testid="listing-grid">
        {listings.map((listing) => {
          const shipping = formatShippingBadge(listing);
          const mpLabel = MARKETPLACE_LABELS[listing.marketplace];
          const key = `${listing.marketplace}:${listing.marketplaceListingId}`;
          const isWatchlisted = watchlistedKeys?.has(key) ?? false;
          const isNew = newListingKeys?.has(key) ?? false;
          const isVisualMatch =
            showVisualMatch && listing.visualMatch
              ? isVisualMatchAtOrAboveThreshold(listing.visualMatch.score, visualThreshold)
              : false;

          return (
            <article
              key={key}
              className={isVisualMatch ? 'listing-card listing-card-visual-match' : 'listing-card'}
            >
              <a
                href={listing.url}
                target="_blank"
                rel="noopener noreferrer"
                className="listing-thumb-link"
                tabIndex={-1}
              >
                {listing.thumbnailUrl ? (
                  <img
                    src={listing.thumbnailUrl}
                    alt={listing.title}
                    loading="lazy"
                    className="listing-thumb-img"
                  />
                ) : (
                  <div className="thumb-placeholder" aria-label="No image available">
                    No image
                  </div>
                )}
              </a>

              <div className="flex flex-1 flex-col gap-1.5 p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`mp-badge mp-badge-${listing.marketplace}`}>{mpLabel}</span>
                    {isNew && <span className="new-badge">New</span>}
                    {listing.listingFormat === 'auction' && (
                      <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900">
                        Auction
                      </span>
                    )}
                    {showVisualMatch && listing.visualMatch && (
                      <VisualScorePill
                        visualMatch={listing.visualMatch}
                        threshold={visualThreshold}
                        onCompare={() => setSelectedComparison(listing)}
                      />
                    )}
                  </div>
                  {onToggleWatchlist && (
                    <button
                      type="button"
                      aria-pressed={isWatchlisted}
                      aria-label={isWatchlisted ? 'Remove from Watchlist' : 'Save to Watchlist'}
                      onClick={() => onToggleWatchlist(listing)}
                      className="watchlist-toggle-btn"
                    >
                      {isWatchlisted ? '★ Saved' : '☆ Save'}
                    </button>
                  )}
                </div>

                <a
                  href={listing.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="line-clamp-2 text-sm font-semibold text-slate-900 no-underline hover:text-blue-700 hover:underline"
                >
                  {listing.title}
                </a>

                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="text-base font-bold text-slate-900 tabular">
                    {formatUsd(listing.price)}
                  </span>
                  {listing.listingFormat === 'auction' && (
                    <span className="text-xs text-slate-600 tabular">
                      {listing.bidCount ?? 0} {listing.bidCount === 1 ? 'bid' : 'bids'}
                    </span>
                  )}
                </div>

                {listing.listingFormat === 'auction' && listing.buyNowPrice != null && (
                  <div className="text-xs font-medium text-slate-700 tabular">
                    Buy Now {formatUsd(listing.buyNowPrice)}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <span className={shipping.className}>{shipping.label}</span>
                  {listing.conditionLabel && (
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-700">
                      {listing.conditionLabel}
                    </span>
                  )}
                  {listing.locationLabel && (
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">
                      {listing.locationLabel}
                    </span>
                  )}
                </div>
              </div>
            </article>
          );
        })}
      </div>
      <VisualComparisonDialog
        listing={showVisualMatch ? selectedComparison : null}
        onClose={() => setSelectedComparison(null)}
      />
    </>
  );
}
