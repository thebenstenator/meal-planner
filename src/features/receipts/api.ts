import { matchCanonical } from '@/features/ingredients/api';
import { addPriceRecord } from '@/features/pricing/api';
import { storeKey } from '@/features/receipts/line-codes';
import {
  lineKeys,
  resolveLine,
  type Confidence,
  type Match,
  type MatchSource,
  type Remembered,
  type ResolveDeps,
} from '@/features/receipts/resolve-line';
import { invokeAiFunction } from '@/features/recipes/import';
import { lookupBarcode } from '@/features/scanner/open-food-facts';
import { parse } from '@/lib/ingredients/parse';
import { supabase } from '@/lib/supabase/client';

export const receiptKeys = {
  trips: (householdId: string) => ['trips', householdId] as const,
  tripTotals: (householdId: string, start: string, end: string) =>
    ['trip-totals', householdId, start, end] as const,
  /** Trips with their lines, for the monthly breakdown. Shares the tripTotals prefix. */
  tripLines: (householdId: string, start: string, end: string) =>
    ['trip-totals', 'lines', householdId, start, end] as const,
  /** Prefix that matches every tripTotals query, for range-agnostic invalidation. */
  tripTotalsAll: () => ['trip-totals'] as const,
};

export interface ParsedReceiptLine {
  description: string;
  /** Digits printed with the line — a UPC, a produce PLU, or a store item number. */
  code: string | null;
  /** The reader's plain-English reading of what the line is ("whole milk"). */
  product: string | null;
  /** Package size the line shows or implies ("1 gal"), if any. */
  packageSize: string | null;
  confidence: Confidence | null;
  quantity: number | null;
  unit: string | null;
  totalPriceCents: number | null;
  unitPriceCents: number | null;
}

export interface ParsedReceipt {
  storeName: string | null;
  purchasedOn: string | null;
  totalCents: number | null;
  lineItems: ParsedReceiptLine[];
}

/** One reviewable receipt line: parsed + matched, editable before saving. */
export interface ReceiptLineDraft {
  raw: string;
  parsedName: string;
  canonicalId: string | null;
  canonicalName: string | null;
  quantity: number | null;
  unit: string | null;
  /** Line total, integer cents. */
  priceCents: number | null;
  needsReview: boolean;
  /** Printed code on the line, if any (receipt lines only). */
  code?: string | null;
  /** What the line is in plain English — the reader's reading, or a barcode's product name. */
  product?: string | null;
  /** What decided the match, for the review screen ("remembered", "barcode"…). */
  matchSource?: MatchSource | null;
  /** True for lines read off a receipt — the only ones worth remembering. */
  fromReceipt?: boolean;
}

interface ReceiptResponse {
  receipt: {
    store_name: string | null;
    purchased_on: string | null;
    total_cents: number | null;
    line_items: {
      description: string;
      // Optional: tests (and an older function deploy) may omit them.
      code?: string | null;
      product?: string | null;
      package_size?: string | null;
      confidence?: Confidence | null;
      quantity: number | null;
      unit: string | null;
      total_price_cents: number | null;
      unit_price_cents: number | null;
    }[];
  };
}

/** What helps the reader decode abbreviations: the store, and what was on the list. */
export interface ReceiptHints {
  storeName?: string | null;
  expectedItems?: string[];
}

/** Call the parse-receipt Edge Function (Anthropic key stays server-side, metered). */
export async function parseReceiptImages(
  householdId: string,
  images: { media_type: string; data: string }[],
  hints: ReceiptHints = {},
): Promise<ParsedReceipt> {
  const data = await invokeAiFunction<ReceiptResponse>(
    'parse-receipt',
    {
      images,
      household_id: householdId,
      hints: { store_name: hints.storeName ?? null, expected_items: hints.expectedItems ?? [] },
    },
    'Could not read that receipt',
  );
  const r = data.receipt;
  return {
    storeName: r.store_name,
    purchasedOn: r.purchased_on,
    totalCents: r.total_cents,
    lineItems: r.line_items.map((l) => ({
      description: l.description,
      code: l.code ?? null,
      product: l.product ?? null,
      packageSize: l.package_size ?? null,
      confidence: l.confidence ?? null,
      quantity: l.quantity,
      unit: l.unit,
      totalPriceCents: l.total_price_cents,
      unitPriceCents: l.unit_price_cents,
    })),
  };
}

/** The household's remembered receipt lines (ADR 0023), as a lookup. */
async function fetchRemembered(householdId: string): Promise<Remembered> {
  const { data, error } = await supabase
    .from('receipt_line_alias')
    .select('store_key, line_key, canonical_ingredient_id, updated_at, canonical_ingredient(name)')
    .eq('household_id', householdId)
    .order('updated_at', { ascending: false });
  if (error) throw error;
  const byStore = new Map<string, Match>();
  const anyStore = new Map<string, Match>();
  for (const row of data ?? []) {
    const match = { id: row.canonical_ingredient_id, name: row.canonical_ingredient?.name ?? '' };
    byStore.set(`${row.store_key}|${row.line_key}`, match);
    // Newest first, so the latest confirmation wins for "any store".
    if (!anyStore.has(row.line_key)) anyStore.set(row.line_key, match);
  }
  return {
    get: (store, key) =>
      (store === '' ? anyStore.get(key) : byStore.get(`${store}|${key}`)) ?? null,
  };
}

/**
 * Turn read lines into reviewable drafts (ADR 0023): remembered lines first,
 * then produce codes and barcode lookups, then the reader's plain-English
 * reading, then the raw text. A barcode's (or the line's) package size fills in
 * what was bought when the line didn't say, so price history gets real sizes.
 */
export async function toReceiptDrafts(
  householdId: string,
  parsed: ParsedReceipt,
): Promise<ReceiptLineDraft[]> {
  const remembered: Remembered = await fetchRemembered(householdId).catch(() => ({
    get: () => null,
  }));
  const barcodeCache = new Map<string, ReturnType<typeof lookupBarcode>>();
  const deps: ResolveDeps = {
    remembered,
    matchName: async (name) => {
      const m = await matchCanonical(householdId, name).catch(() => null);
      return m ? { id: m.canonicalIngredientId, name: m.name } : null;
    },
    lookupBarcode: (code) => {
      if (!barcodeCache.has(code)) barcodeCache.set(code, lookupBarcode(code));
      return barcodeCache.get(code) as ReturnType<typeof lookupBarcode>;
    },
  };

  return Promise.all(
    parsed.lineItems.map(async (line) => {
      const r = await resolveLine(line, parsed.storeName, deps);
      const size = r.size ?? (line.packageSize ? sizeOf(line.packageSize) : null);
      const bought = boughtAmount(line.quantity, line.unit, size);
      return {
        raw: line.description,
        parsedName: line.product ?? r.barcodeName ?? line.description,
        canonicalId: r.canonicalId,
        canonicalName: r.canonicalName,
        quantity: bought.quantity,
        unit: bought.unit,
        priceCents: line.totalPriceCents,
        needsReview: r.needsReview,
        code: line.code,
        product: r.barcodeName ?? line.product,
        matchSource: r.source,
        fromReceipt: true,
      };
    }),
  );
}

/** "1 gal" → { quantity: 1, unit: 'gal' }, or null. */
function sizeOf(text: string): { quantity: number; unit: string } | null {
  const p = parse(text);
  return p.quantity != null && p.unit != null ? { quantity: p.quantity, unit: p.unit } : null;
}

/**
 * What was bought, for the trip line and price history. A weight or unit on the
 * line wins; otherwise a known package size times the count ("2" × "1 gal").
 */
function boughtAmount(
  quantity: number | null,
  unit: string | null,
  size: { quantity: number; unit: string } | null,
): { quantity: number | null; unit: string | null } {
  if (unit || !size) return { quantity, unit };
  return { quantity: (quantity ?? 1) * size.quantity, unit: size.unit };
}

/**
 * Remember what each confirmed receipt line was (ADR 0023), keyed by its printed
 * code and its text, at this store and in general — so it matches itself next
 * time. Re-confirming a line as something else overwrites the old answer.
 */
export async function rememberReceiptLines(
  householdId: string,
  storeName: string | null,
  lines: ReceiptLineDraft[],
): Promise<void> {
  const store = storeKey(storeName);
  const rows = new Map<
    string,
    { store_key: string; line_key: string; canonical_ingredient_id: string }
  >();
  for (const line of lines) {
    if (!line.fromReceipt || !line.canonicalId) continue;
    for (const key of lineKeys({ code: line.code ?? null, description: line.raw })) {
      for (const s of new Set([store, ''])) {
        rows.set(`${s}|${key}`, {
          store_key: s,
          line_key: key,
          canonical_ingredient_id: line.canonicalId,
        });
      }
    }
  }
  if (rows.size === 0) return;
  const { error } = await supabase.from('receipt_line_alias').upsert(
    [...rows.values()].map((r) => ({
      ...r,
      household_id: householdId,
      updated_at: new Date().toISOString(),
    })),
    { onConflict: 'household_id,store_key,line_key' },
  );
  if (error) throw error;
}

export interface SaveTripInput {
  storeId: string | null;
  purchasedOn: string; // yyyy-MM-dd
  totalCents: number;
  note: string | null;
  lines: ReceiptLineDraft[];
  /**
   * Shopping-list items this trip accounts for. They're linked to the trip so
   * their estimates stop counting as spend on top of its total (ADR 0016).
   */
  coversItemIds?: string[];
  /** The store name the receipt printed — remembered lines are kept per store (ADR 0023). */
  receiptStore?: string | null;
}

/**
 * Persist a reviewed receipt: create the grocery_trip (logs actual spend), its
 * line items, and — for matched lines with a price and a chosen store — append a
 * price_record so future budget estimates get more accurate. Links any list
 * items the trip covers. Returns the trip id.
 */
export async function saveTrip(householdId: string, input: SaveTripInput): Promise<string> {
  const { data: trip, error: tripErr } = await supabase
    .from('grocery_trip')
    .insert({
      household_id: householdId,
      store_id: input.storeId,
      purchased_on: input.purchasedOn,
      total_cents: input.totalCents,
      note: input.note,
    })
    .select('id')
    .single();
  if (tripErr) throw tripErr;
  const tripId = trip.id as string;

  const rows = input.lines.map((l, i) => ({
    trip_id: tripId,
    household_id: householdId,
    raw_text: l.raw,
    canonical_ingredient_id: l.canonicalId,
    quantity: l.quantity,
    unit: l.unit,
    price_cents: l.priceCents,
    position: i,
  }));
  if (rows.length > 0) {
    const { error: linesErr } = await supabase.from('trip_line_item').insert(rows);
    if (linesErr) throw linesErr;
  }

  if (input.coversItemIds && input.coversItemIds.length > 0) {
    const { error: linkErr } = await supabase
      .from('shopping_list_item')
      .update({ trip_id: tripId })
      .in('id', input.coversItemIds);
    if (linkErr) throw linkErr;
  }

  // Saving is the confirmation: remember what each receipt line was. Best
  // effort — the trip is already logged, and a miss just means asking again.
  await rememberReceiptLines(householdId, input.receiptStore ?? null, input.lines).catch((err) =>
    console.warn('Could not remember receipt lines', err),
  );

  // Feed prices only when we have a store, a match, and a line price.
  if (input.storeId) {
    for (const l of input.lines) {
      if (!l.canonicalId || l.priceCents == null) continue;
      await addPriceRecord(householdId, {
        canonicalId: l.canonicalId,
        storeId: input.storeId,
        priceCents: l.priceCents,
        packageQuantity: l.quantity && l.quantity > 0 ? l.quantity : 1,
        packageUnit: l.unit || 'each',
        source: 'receipt_ocr',
      });
    }
  }

  return tripId;
}

export interface TripSummary {
  id: string;
  purchasedOn: string;
  totalCents: number;
  storeName: string | null;
  itemCount: number;
  /** Archived from checked items on clear, priced from estimates. */
  isEstimated: boolean;
}

/** Recent trips for the trip log, newest first. */
export async function listTrips(householdId: string): Promise<TripSummary[]> {
  const { data, error } = await supabase
    .from('grocery_trip')
    .select(
      'id, purchased_on, total_cents, is_estimated, store(name), trip_line_item(count)',
    )
    .eq('household_id', householdId)
    .order('purchased_on', { ascending: false })
    .limit(50);
  if (error) throw error;
  return (data ?? []).map((t) => ({
    id: t.id,
    purchasedOn: t.purchased_on,
    totalCents: t.total_cents,
    storeName: t.store?.name ?? null,
    itemCount: t.trip_line_item?.[0]?.count ?? 0,
    isEstimated: t.is_estimated,
  }));
}

export async function deleteTrip(id: string): Promise<void> {
  const { error } = await supabase.from('grocery_trip').delete().eq('id', id);
  if (error) throw error;
}

export interface TripTotal {
  purchasedOn: string;
  totalCents: number;
}

/** Trip totals within [start, end] (inclusive) — feeds actual-spend rollups. */
export async function fetchTripTotalsInRange(
  householdId: string,
  start: string,
  end: string,
): Promise<TripTotal[]> {
  const { data, error } = await supabase
    .from('grocery_trip')
    .select('purchased_on, total_cents')
    .eq('household_id', householdId)
    .gte('purchased_on', start)
    .lte('purchased_on', end);
  if (error) throw error;
  return (data ?? []).map((t) => ({ purchasedOn: t.purchased_on, totalCents: t.total_cents }));
}

export interface TripWithLines {
  totalCents: number;
  isEstimated: boolean;
  lines: Array<{
    rawText: string;
    canonicalId: string | null;
    /** The canonical ingredient's own category, before household overrides. */
    canonicalCategory: string | null;
    priceCents: number | null;
  }>;
}

/** Trips purchased within [start, end] with their line items — where the money went. */
export async function fetchTripsWithLines(
  householdId: string,
  start: string,
  end: string,
): Promise<TripWithLines[]> {
  const { data, error } = await supabase
    .from('grocery_trip')
    .select(
      'total_cents, is_estimated, trip_line_item(raw_text, canonical_ingredient_id, price_cents, canonical_ingredient(category))',
    )
    .eq('household_id', householdId)
    .gte('purchased_on', start)
    .lte('purchased_on', end);
  if (error) throw error;
  return (data ?? []).map((t) => ({
    totalCents: t.total_cents,
    isEstimated: t.is_estimated,
    lines: (t.trip_line_item ?? []).map((l) => ({
      rawText: l.raw_text,
      canonicalId: l.canonical_ingredient_id,
      canonicalCategory: l.canonical_ingredient?.category ?? null,
      priceCents: l.price_cents,
    })),
  }));
}
