// The end of a shopping trip: log what you spent, reconcile a receipt if you
// want the detail, then clear the list.
//
// Ordering is the whole point. Logging the trip links the checked-off items to
// it, so they stop counting as spend on their own (ADR 0016); clearing first
// would archive them as an estimate and the logged total would then count them
// twice. So clearing is offered last — after the trip is logged — and never as a
// standalone step inside this flow.

import { format } from 'date-fns';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Loading } from '@/components/ui/loading';
import { useEntitlement } from '@/features/billing/use-entitlement';
import { CanonicalCombobox } from '@/features/ingredients/components/canonical-combobox';
import { shouldTrackInPantry } from '@/features/pantry/track-decision';
import {
  useAddCanonicalToPantry,
  useApplyPurchaseToPantry,
  usePantryPrefs,
} from '@/features/pantry/use-pantry';
import { useListPricing } from '@/features/pricing/use-list-pricing';
import { useStores } from '@/features/pricing/use-pricing';
import type { ReceiptLineDraft } from '@/features/receipts/api';
import { PhotoInput } from '@/features/receipts/components/photo-input';
import { ReceiptLineReading } from '@/features/receipts/components/receipt-line-reading';
import { centsToDollars, dollarsToCents } from '@/features/receipts/money';
import { useSaveTrip, useScanReceipt } from '@/features/receipts/use-receipts';
import { fileToImage, ImportError } from '@/features/recipes/import';
import type { ShoppingItem } from '@/features/shopping-list/api';
import { reconcileTrip, type TripReconciliation } from '@/features/shopping-list/reconcile-trip';
import { useClearCheckedItems, useToggleItem } from '@/features/shopping-list/use-shopping-list';
import { formatCurrency } from '@/lib/utils/format-currency';

type Img = { media_type: string; data: string; preview: string };
type Recon = TripReconciliation<ReceiptLineDraft, ShoppingItem>;

function todayISO(): string {
  return format(new Date(), 'yyyy-MM-dd');
}

/**
 * "Finish trip", shown once anything on the list is checked off. Opens the
 * closeout; renders nothing on an untouched list so it stays out of the way
 * while you're still shopping.
 *
 * The bare "clear checked" sits beside it for the trips you don't want to log —
 * a running list you topped up, where typing a total isn't worth it. The spend
 * still counts, kept as an estimate.
 */
export function FinishTrip({
  listId,
  listName,
  items,
}: {
  listId: string;
  listName: string;
  items: ShoppingItem[];
}) {
  const [open, setOpen] = useState(false);
  const checkedCount = items.filter((i) => i.isChecked).length;
  if (checkedCount === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" onClick={() => setOpen(true)} data-testid="finish-trip">
        Finish trip
      </Button>
      <ClearChecked listId={listId} items={items} count={checkedCount} />
      {/* Mounted only while open so every visit starts clean rather than
          resuming a half-typed total from the last trip. */}
      {open && (
        <FinishTripDialog
          listId={listId}
          listName={listName}
          items={items}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * Clear the checked items without typing a trip total. Confirms first, since
 * the items leave the list for good — though their estimated cost stays in
 * spending as an estimated trip.
 */
function ClearChecked({
  listId,
  items,
  count,
}: {
  listId: string;
  items: ShoppingItem[];
  count: number;
}) {
  const clear = useClearCheckedItems(listId, items);
  const [confirming, setConfirming] = useState(false);

  if (!confirming) {
    return (
      <button
        type="button"
        className="text-muted-foreground text-xs underline"
        onClick={() => setConfirming(true)}
      >
        clear {count} checked
      </button>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-muted-foreground">Clear? The cost stays in spending.</span>
      <Button
        size="sm"
        variant="destructive"
        className="h-7"
        disabled={clear.isPending}
        onClick={async () => {
          await clear.mutateAsync();
          setConfirming(false);
        }}
      >
        {clear.isPending ? <Loading>Clearing</Loading> : 'Clear'}
      </Button>
      <Button size="sm" variant="ghost" className="h-7" onClick={() => setConfirming(false)}>
        Cancel
      </Button>
    </span>
  );
}

function FinishTripDialog({
  listId,
  listName,
  items,
  onClose,
}: {
  listId: string;
  listName: string;
  items: ShoppingItem[];
  onClose: () => void;
}) {
  const pricing = useListPricing(items);
  const { isPremium, isLoading: entLoading } = useEntitlement();
  const { data: pantryPrefs } = usePantryPrefs();
  const { data: stores } = useStores();

  const scan = useScanReceipt();
  const save = useSaveTrip();
  const toggle = useToggleItem(listId);
  const applyToPantry = useApplyPurchaseToPantry();
  const addToPantry = useAddCanonicalToPantry();
  const clearChecked = useClearCheckedItems(listId, items);

  const checked = items.filter((i) => i.isChecked);
  const estimateCents = checked.reduce(
    (sum, it) => sum + (it.actualCostCents ?? pricing.byItemId.get(it.id)?.estimatedCents ?? 0),
    0,
  );

  const [step, setStep] = useState<'entry' | 'review' | 'logged'>('entry');
  const [total, setTotal] = useState('');
  const [pricesOpen, setPricesOpen] = useState(false);
  // Seeded only from prices the shopper actually recorded. Estimates stay out:
  // anything in here can become a price_record, and a guess written as a paid
  // price would feed back into future estimates as if it were real.
  const [itemPrices, setItemPrices] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      checked
        .filter((it) => it.actualCostCents != null)
        .map((it) => [it.id, centsToDollars(it.actualCostCents as number)]),
    ),
  );
  const [images, setImages] = useState<Img[]>([]);
  const [recon, setRecon] = useState<Recon | null>(null);
  const [receiptLines, setReceiptLines] = useState<ReceiptLineDraft[]>([]);
  const [receiptStore, setReceiptStore] = useState<string | null>(null);
  // Editable price per receipt line, keyed by its index in `receiptLines`. This
  // is the confirmation the shopper checks — seeded from the scanned prices, then
  // saved back onto the matched items so it sharpens future estimates.
  const [receiptPrices, setReceiptPrices] = useState<Record<number, string>>({});
  // The shopper's own match for an off-list line, by line index. Remembered on
  // save, so the same receipt line matches itself next time (ADR 0023).
  const [picks, setPicks] = useState<Record<number, { id: string; name: string }>>({});
  const [receiptDate, setReceiptDate] = useState<string | null>(null);
  const [missedSel, setMissedSel] = useState<Record<string, boolean>>({});
  const [offListSel, setOffListSel] = useState<Record<number, boolean>>({});
  const [error, setError] = useState<{ message: string; limitReached: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const totalCents = dollarsToCents(total);
  const stillChecked = items.filter((i) => i.isChecked).length;

  async function addFiles(files: FileList | null) {
    if (!files) return;
    const next = await Promise.all(
      [...files].map(async (f) => {
        const img = await fileToImage(f);
        return { media_type: img.media_type, data: img.data, preview: img.preview };
      }),
    );
    setImages((prev) => [...prev, ...next].slice(0, 6));
  }

  async function onScan() {
    setError(null);
    try {
      const store = (stores ?? []).find((s) => s.id === pricing.storeId);
      const { parsed, drafts } = await scan.mutateAsync({
        images: images.map((i) => ({ media_type: i.media_type, data: i.data })),
        // The store and what was on the list help decode abbreviations.
        hints: { storeName: store?.name ?? null, expectedItems: items.map((i) => i.displayName) },
      });
      const r = reconcileTrip(drafts, items);
      setReceiptLines(drafts);
      setReceiptStore(parsed.storeName);
      setReceiptPrices(Object.fromEntries(drafts.map((d, i) => [i, centsToDollars(d.priceCents)])));
      setPicks({});
      setRecon(r);
      setReceiptDate(parsed.purchasedOn);
      if (parsed.totalCents != null) setTotal(centsToDollars(parsed.totalCents));
      // Everything the receipt says you bought but didn't tick is pre-selected —
      // the receipt is the better witness. Off-list items follow the same
      // food/non-food call as check-off, so a normal trip is one tap.
      setMissedSel(Object.fromEntries(r.missed.map(({ item }) => [item.id, true])));
      setOffListSel(
        Object.fromEntries(
          r.offList.map((line) => [
            drafts.indexOf(line),
            shouldTrackInPantry(
              { canonicalId: line.canonicalId, category: null, displayName: line.raw },
              pantryPrefs ?? {},
            ),
          ]),
        ),
      );
      setStep('review');
    } catch (err) {
      const e = err as ImportError;
      setError({ message: e.message, limitReached: e instanceof ImportError && e.limitReached });
    }
  }

  /** The checked list items as trip lines, priced only where a price was given. */
  function linesFromList(): ReceiptLineDraft[] {
    return checked.map((it) => ({
      raw: it.displayName,
      parsedName: it.displayName,
      canonicalId: it.canonicalId,
      canonicalName: it.canonicalId ? it.displayName : null,
      // What was actually bought, when the list worked it out in packages.
      quantity: it.purchase ? it.purchase.totalPurchaseQuantity : it.totalQuantity,
      unit: it.purchase ? it.purchase.packageUnit : it.unit,
      priceCents: dollarsToCents(itemPrices[it.id] ?? ''),
      needsReview: false,
    }));
  }

  /**
   * A receipt line as it'll be saved: the shopper's pick, else what it matched,
   * else the ingredient of the list item it was paired with — so a line matched
   * to the list by name still records a price and is remembered.
   */
  function finalLine(i: number): ReceiptLineDraft {
    const line = receiptLines[i] as ReceiptLineDraft;
    const pick = picks[i];
    const paired = recon
      ? [...recon.confirmed, ...recon.missed].find((p) => p.line === line)?.item
      : undefined;
    const canonicalId = pick?.id ?? line.canonicalId ?? paired?.canonicalId ?? null;
    return {
      ...line,
      canonicalId,
      canonicalName: pick?.name ?? line.canonicalName ?? (paired?.canonicalId ? paired.displayName : null),
      priceCents: dollarsToCents(receiptPrices[i] ?? '') ?? line.priceCents,
      ...(pick ? { needsReview: false, matchSource: null } : {}),
    };
  }

  async function onLog() {
    if (totalCents == null) return;
    setBusy(true);
    setError(null);
    try {
      const lines = recon ? receiptLines.map((_, i) => finalLine(i)) : linesFromList();
      await save.mutateAsync({
        storeId: pricing.storeId,
        purchasedOn: receiptDate ?? todayISO(),
        totalCents,
        note: listName,
        lines,
        receiptStore,
        // Everything this total pays for: what's ticked, plus what the receipt
        // caught you missing (ticked below). Linking them stops their estimates
        // counting again on top of the trip.
        coversItemIds: [
          ...checked.map((i) => i.id),
          ...(recon?.missed ?? [])
            .filter(({ item }) => missedSel[item.id])
            .map(({ item }) => item.id),
        ],
      });

      if (recon) {
        // Tick what the receipt caught you missing, and run it through the same
        // pantry gate a manual tick would have.
        for (const { item } of recon.missed) {
          if (!missedSel[item.id]) continue;
          toggle.mutate({ itemId: item.id, checked: true });
          applyToPantry.mutate({ item, checked: true });
        }
        const adds = recon.offList
          .map((line) => receiptLines.indexOf(line))
          .filter((i) => offListSel[i])
          .map((i) => lines[i] as ReceiptLineDraft)
          .filter((line) => line.canonicalId)
          .map((line) => ({
            canonicalId: line.canonicalId as string,
            quantity: line.quantity,
            unit: line.unit,
          }));
        if (adds.length > 0) await addToPantry.mutateAsync(adds);
      }
      setStep('logged');
    } catch (err) {
      setError({ message: (err as Error).message, limitReached: false });
    } finally {
      setBusy(false);
    }
  }

  const title =
    step === 'logged' ? 'Trip logged' : step === 'review' ? 'Check the receipt' : 'Finish trip';

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="finish-trip-title"
        className="bg-background w-full max-w-md rounded-lg border shadow-lg"
      >
        <div className="flex items-center justify-between border-b px-5 py-3">
          <h2 id="finish-trip-title" className="font-semibold">
            {title}
          </h2>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>

        <div className="space-y-5 p-5">
          {step === 'logged' ? (
            <LoggedStep
              stillChecked={stillChecked}
              clearing={clearChecked.isPending}
              onClear={async () => {
                await clearChecked.mutateAsync();
                onClose();
              }}
              onKeep={onClose}
            />
          ) : step === 'entry' ? (
            <>
              <p className="text-sm">
                {checked.length} item{checked.length === 1 ? '' : 's'} checked off
                {estimateCents > 0 && (
                  <span className="text-muted-foreground">
                    {' '}
                    · about {formatCurrency(estimateCents)} at your prices
                  </span>
                )}
              </p>

              {!entLoading && (
                <ReceiptScan
                  isPremium={isPremium}
                  images={images}
                  onAddFiles={addFiles}
                  onRemove={(i) => setImages((prev) => prev.filter((_, j) => j !== i))}
                  onScan={onScan}
                  scanning={scan.isPending}
                  error={error}
                />
              )}

              {isPremium && (
                <div className="text-muted-foreground flex items-center gap-3 text-xs">
                  <span className="bg-border h-px flex-1" />
                  or enter the total yourself
                  <span className="bg-border h-px flex-1" />
                </div>
              )}

              <TotalField value={total} onChange={setTotal} />

              <PricePass
                items={checked}
                open={pricesOpen}
                onToggleOpen={() => setPricesOpen((v) => !v)}
                values={itemPrices}
                onChange={(id, v) => setItemPrices((prev) => ({ ...prev, [id]: v }))}
                hasStore={!!pricing.storeId}
              />
            </>
          ) : (
            recon && (
              <>
                <ReviewSummary
                  recon={recon}
                  store={receiptStore}
                  date={receiptDate}
                  lineCount={receiptLines.length}
                />
                <TotalField value={total} onChange={setTotal} />
                <ReviewLists
                  recon={recon}
                  receiptLines={receiptLines}
                  finalLine={finalLine}
                  prices={receiptPrices}
                  onPrice={(i, v) => setReceiptPrices((p) => ({ ...p, [i]: v }))}
                  onPick={(i, id, name) => setPicks((p) => ({ ...p, [i]: { id, name } }))}
                  hasStore={!!pricing.storeId}
                  missedSel={missedSel}
                  onMissed={(id, v) => setMissedSel((p) => ({ ...p, [id]: v }))}
                  offListSel={offListSel}
                  onOffList={(i, v) => setOffListSel((p) => ({ ...p, [i]: v }))}
                />
              </>
            )
          )}

          {step !== 'logged' && (
            <div className="space-y-2 border-t pt-4">
              {error && step === 'review' && (
                <p className="text-destructive text-sm">{error.message}</p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={onLog} disabled={totalCents == null || busy}>
                  {busy ? <Loading>Logging</Loading> : 'Log trip'}
                </Button>
                {step === 'review' ? (
                  <Button variant="ghost" onClick={() => setStep('entry')} disabled={busy}>
                    Rescan
                  </Button>
                ) : (
                  <Button variant="ghost" onClick={onClose}>
                    Cancel
                  </Button>
                )}
              </div>
              {totalCents == null && (
                <p className="text-muted-foreground text-xs">
                  {step === 'review'
                    ? 'We couldn’t read the total — enter it to log this trip.'
                    : 'Enter the total from your receipt to log this trip.'}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The amount actually paid — left blank on purpose (see below). */
function TotalField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <label className="block space-y-1 text-sm">
      <span className="font-medium">Receipt total</span>
      <div className="flex items-center gap-1">
        <span>$</span>
        <Input
          inputMode="decimal"
          aria-label="Trip total"
          // Left blank on purpose: prefilling the estimate makes it far too easy
          // to log a guess as real spend, which is exactly the number the budget
          // is supposed to be honest about.
          placeholder="0.00"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="h-9 w-28"
        />
      </div>
    </label>
  );
}

/** The optional per-item pass — folded away, since the total alone is enough. */
function PricePass({
  items,
  open,
  onToggleOpen,
  values,
  onChange,
  hasStore,
}: {
  items: ShoppingItem[];
  open: boolean;
  onToggleOpen: () => void;
  values: Record<string, string>;
  onChange: (id: string, value: string) => void;
  hasStore: boolean;
}) {
  return (
    <div className="rounded-md border">
      <button
        type="button"
        onClick={onToggleOpen}
        aria-expanded={open}
        className="hover:bg-accent flex w-full items-center justify-between px-3 py-2 text-left text-sm"
      >
        <span>Add what each item cost (optional)</span>
        <span className="text-muted-foreground text-xs">{open ? 'hide' : 'show'}</span>
      </button>
      {open && (
        <div className="space-y-2 border-t p-3">
          <p className="text-muted-foreground text-xs">
            {hasStore
              ? 'Anything you fill in sharpens future estimates for your store. Skip what you don’t care about.'
              : 'Set a default store to also turn these into price history.'}
          </p>
          {items.map((it) => (
            <div key={it.id} className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{it.displayName}</span>
              <span className="text-muted-foreground">$</span>
              <Input
                inputMode="decimal"
                aria-label={`Price paid for ${it.displayName}`}
                value={values[it.id] ?? ''}
                onChange={(e) => onChange(it.id, e.target.value)}
                className="h-8 w-20"
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Scanning the receipt — clearly labelled as that, with what it does, the
 * photos taken so far, and one button to read them. Free users see what it
 * would do instead.
 */
function ReceiptScan({
  isPremium,
  images,
  onAddFiles,
  onRemove,
  onScan,
  scanning,
  error,
}: {
  isPremium: boolean;
  images: Img[];
  onAddFiles: (files: FileList | null) => void;
  onRemove: (i: number) => void;
  onScan: () => void;
  scanning: boolean;
  error: { message: string; limitReached: boolean } | null;
}) {
  const photoButton =
    'hover:bg-accent inline-flex cursor-pointer items-center justify-center rounded-md border px-3 py-2 text-sm';
  return (
    <section className="space-y-3 rounded-lg border p-3" aria-labelledby="receipt-scan-title">
      <div className="space-y-0.5">
        <h3 id="receipt-scan-title" className="text-sm font-medium">
          Scan your receipt
        </h3>
        <p className="text-muted-foreground text-xs">
          {isPremium
            ? 'We’ll read the total and every item, check them against this list, and update your prices. Long receipt? Take a photo of each part.'
            : 'Scanning reads the total and every item for you — a premium feature. Enter the total below instead.'}
        </p>
      </div>

      {isPremium && (
        <>
          {images.length > 0 && (
            <ul className="grid grid-cols-4 gap-2">
              {images.map((img, i) => (
                <li key={i} className="relative">
                  <img
                    src={img.preview}
                    alt={`Receipt photo ${i + 1}`}
                    className="h-20 w-full rounded object-cover"
                  />
                  <button
                    type="button"
                    aria-label={`Remove receipt photo ${i + 1}`}
                    className="bg-background absolute right-1 top-1 rounded-full border px-1.5 text-xs"
                    onClick={() => onRemove(i)}
                  >
                    ✕
                  </button>
                </li>
              ))}
            </ul>
          )}

          {images.length < 6 && (
            <div className="grid grid-cols-2 gap-2">
              <PhotoInput onAddFiles={onAddFiles} capture className={photoButton}>
                📷 {images.length === 0 ? 'Take photo' : 'Add a photo'}
              </PhotoInput>
              <PhotoInput onAddFiles={onAddFiles} className={photoButton}>
                Upload photo
              </PhotoInput>
            </div>
          )}
          {images.length > 0 && (
            <Button className="w-full" onClick={onScan} disabled={scanning}>
              {scanning ? (
                <Loading>Reading receipt</Loading>
              ) : (
                `Read receipt (${images.length} photo${images.length === 1 ? '' : 's'})`
              )}
            </Button>
          )}

          {error && (
            <p className="text-destructive text-sm">
              {error.limitReached ? 'You’ve used this month’s receipt scans.' : error.message}
            </p>
          )}
        </>
      )}
    </section>
  );
}

function ReviewSummary({
  recon,
  store,
  date,
  lineCount,
}: {
  recon: Recon;
  store: string | null;
  date: string | null;
  lineCount: number;
}) {
  const where = [store, date ? format(new Date(`${date}T00:00:00`), 'MMM d') : null]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className="space-y-1 text-sm">
      <p>
        {lineCount} item{lineCount === 1 ? '' : 's'} on the receipt
        {where && <span className="text-muted-foreground"> · {where}</span>}
      </p>
      <p className="text-muted-foreground text-xs">
        {recon.confirmed.length} matched your list
        {recon.missed.length > 0 && <> · {recon.missed.length} you didn’t tick off</>}
        {recon.offList.length > 0 && <> · {recon.offList.length} not on the list</>}
      </p>
    </div>
  );
}

function ReviewLists({
  recon,
  receiptLines,
  finalLine,
  prices,
  onPrice,
  onPick,
  hasStore,
  missedSel,
  onMissed,
  offListSel,
  onOffList,
}: {
  recon: Recon;
  receiptLines: ReceiptLineDraft[];
  finalLine: (index: number) => ReceiptLineDraft;
  prices: Record<number, string>;
  onPrice: (index: number, value: string) => void;
  onPick: (index: number, id: string, name: string) => void;
  hasStore: boolean;
  missedSel: Record<string, boolean>;
  onMissed: (id: string, value: boolean) => void;
  offListSel: Record<number, boolean>;
  onOffList: (index: number, value: boolean) => void;
}) {
  // Everything the receipt matched to your list — bought and ticked, or bought
  // and missed — is a thing you paid for; let the shopper confirm each price.
  const missedIds = new Set(recon.missed.map(({ item }) => item.id));
  const bought = [...recon.confirmed, ...recon.missed];

  return (
    <div className="space-y-5">
      {bought.length > 0 && (
        <section className="space-y-2">
          <div>
            <h3 className="text-sm font-medium">On your list</h3>
            <p className="text-muted-foreground text-xs">
              {hasStore
                ? 'Check what each cost — these update your store prices.'
                : 'Check what each cost. Set a default store to also save these as price history.'}
            </p>
          </div>
          <ul className="divide-y rounded-md border">
            {bought.map(({ line, item }) => {
              const idx = receiptLines.indexOf(line);
              const missed = missedIds.has(item.id);
              return (
                <li key={item.id} className="flex items-center gap-2 px-3 py-2 text-sm">
                  <div className="min-w-0 flex-1">
                    <div className="truncate">{item.displayName}</div>
                    <div className="text-muted-foreground truncate font-mono text-[11px]">
                      {line.raw}
                    </div>
                    {missed && (
                      <label className="mt-1 flex items-center gap-1.5 text-xs">
                        <input
                          type="checkbox"
                          checked={!!missedSel[item.id]}
                          onChange={(e) => onMissed(item.id, e.target.checked)}
                        />
                        Not ticked off — tick it off now
                      </label>
                    )}
                  </div>
                  <span className="text-muted-foreground">$</span>
                  <Input
                    inputMode="decimal"
                    aria-label={`Price paid for ${item.displayName}`}
                    value={prices[idx] ?? ''}
                    onChange={(e) => onPrice(idx, e.target.value)}
                    className="h-8 w-20"
                  />
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {recon.offList.length > 0 && (
        <section className="space-y-2">
          <div>
            <h3 className="text-sm font-medium">Not on your list</h3>
            <p className="text-muted-foreground text-xs">
              Fix any that are wrong — we’ll remember it for next time. Tick to add to your pantry.
            </p>
          </div>
          <ul className="divide-y rounded-md border">
            {recon.offList.map((line) => {
              const idx = receiptLines.indexOf(line);
              const shown = finalLine(idx);
              return (
                <li key={idx} className="space-y-2 px-3 py-2">
                  <ReceiptLineReading line={shown} />
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <CanonicalCombobox
                        value={{ id: shown.canonicalId, name: shown.canonicalName }}
                        // Seed with a reading, never the raw code — an empty box shows
                        // its prompt.
                        seedName={line.product ?? undefined}
                        onSelect={(id, name) => {
                          if (id && name) onPick(idx, id, name);
                        }}
                        placeholder="What was it?"
                      />
                    </div>
                    <span className="text-muted-foreground text-sm">$</span>
                    <Input
                      inputMode="decimal"
                      aria-label={`Price paid for ${line.raw}`}
                      value={prices[idx] ?? ''}
                      onChange={(e) => onPrice(idx, e.target.value)}
                      className="h-9 w-20"
                    />
                  </div>
                  <label
                    className="flex items-center gap-1.5 text-xs"
                    // Nothing to stock without an ingredient — the line still
                    // counts toward the trip total.
                    title={shown.canonicalId ? undefined : 'Match it to an ingredient first'}
                  >
                    <input
                      type="checkbox"
                      disabled={!shown.canonicalId}
                      checked={!!offListSel[idx] && !!shown.canonicalId}
                      onChange={(e) => onOffList(idx, e.target.checked)}
                    />
                    Add to pantry
                  </label>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {recon.unreceipted.length > 0 && (
        <section className="space-y-1">
          <h3 className="text-sm font-medium">Ticked off, but not on the receipt</h3>
          <p className="text-muted-foreground text-xs">
            Left as they are — you may have a second receipt, or ticked one by mistake.
          </p>
          <p className="text-sm">{recon.unreceipted.map((i) => i.displayName).join(', ')}</p>
        </section>
      )}
    </div>
  );
}

function LoggedStep({
  stillChecked,
  clearing,
  onClear,
  onKeep,
}: {
  stillChecked: number;
  clearing: boolean;
  onClear: () => void;
  onKeep: () => void;
}) {
  return (
    <div className="space-y-3">
      <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300">
        Saved to your spending.
      </p>
      {stillChecked > 0 ? (
        <>
          <p className="text-sm">
            Clear the {stillChecked} checked item{stillChecked === 1 ? '' : 's'} off this list?
            Anything you didn’t buy stays.
          </p>
          <div className="flex items-center gap-2">
            <Button onClick={onClear} disabled={clearing}>
              {clearing ? <Loading>Clearing</Loading> : `Clear ${stillChecked}`}
            </Button>
            <Button variant="ghost" onClick={onKeep}>
              Keep them
            </Button>
          </div>
        </>
      ) : (
        <Button onClick={onKeep}>Done</Button>
      )}
    </div>
  );
}
