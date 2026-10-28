// Turning a receipt line into an ingredient (ADR 0023). Receipts print
// abbreviations and codes, not names, so each line tries the most reliable
// evidence first and records which one decided it — the review screen shows it.

import { classifyCode, pluName, storeKey, textKey, upcCandidates } from '@/features/receipts/line-codes';

/** How a line was matched, most to least trustworthy. */
export type MatchSource = 'remembered' | 'produce' | 'barcode' | 'ai' | 'text';

export type Confidence = 'high' | 'medium' | 'low';

/** One line as the receipt reader returns it. */
export interface ReadLine {
  description: string;
  /** Printed product/produce/store code, if any. */
  code: string | null;
  /** The reader's plain-English reading ("Great Value whole milk, 1 gal"). */
  product: string | null;
  confidence: Confidence | null;
}

export interface Match {
  id: string;
  name: string;
}

export interface Resolution {
  canonicalId: string | null;
  canonicalName: string | null;
  source: MatchSource | null;
  /** Product name from a barcode lookup, when there was one — shown in review. */
  barcodeName: string | null;
  /** Package size from a barcode lookup ("1 gal"), when known. */
  size: { quantity: number; unit: string } | null;
  needsReview: boolean;
}

export interface Remembered {
  /** store key → line key → canonical; '' holds lines seen at any store. */
  get: (store: string, lineKey: string) => Match | null;
}

export interface ResolveDeps {
  remembered: Remembered;
  matchName: (name: string) => Promise<Match | null>;
  lookupBarcode: (code: string) => Promise<{ name: string; size: Resolution['size'] } | null>;
}

/** The memory keys for a line, most specific first. */
export function lineKeys(line: Pick<ReadLine, 'code' | 'description'>): string[] {
  const keys: string[] = [];
  const digits = line.code?.replace(/\D/g, '') ?? '';
  if (digits) keys.push(`code:${digits}`);
  const text = textKey(line.description);
  if (text) keys.push(`text:${text}`);
  return keys;
}

export async function resolveLine(
  line: ReadLine,
  storeName: string | null,
  deps: ResolveDeps,
): Promise<Resolution> {
  const done = (
    match: Match | null,
    source: MatchSource | null,
    extra: Partial<Resolution> = {},
  ): Resolution => ({
    canonicalId: match?.id ?? null,
    canonicalName: match?.name ?? null,
    source: match ? source : null,
    barcodeName: null,
    size: null,
    // Trust what the household confirmed and what a code pins down; an AI
    // reading is trusted only when the reader was sure of it.
    needsReview:
      !match || source === 'text' || (source === 'ai' && line.confidence !== 'high'),
    ...extra,
  });

  // 1. This household has confirmed this exact line before.
  const store = storeKey(storeName);
  for (const key of lineKeys(line)) {
    const hit = deps.remembered.get(store, key) ?? deps.remembered.get('', key);
    if (hit) return done(hit, 'remembered');
  }

  // 2. A printed code: produce PLUs are a fixed standard; barcodes can be looked up.
  const kind = line.code ? classifyCode(line.code) : null;
  if (kind === 'plu') {
    const name = pluName(line.code as string);
    const match = name ? await deps.matchName(name) : null;
    if (match) return done(match, 'produce');
  }
  let barcode: { name: string; size: Resolution['size'] } | null = null;
  if (kind === 'upc') {
    for (const candidate of upcCandidates(line.code as string)) {
      barcode = await deps.lookupBarcode(candidate);
      if (barcode) break;
    }
    if (barcode) {
      const match = await deps.matchName(barcode.name);
      if (match) return done(match, 'barcode', { barcodeName: barcode.name, size: barcode.size });
    }
  }
  const extra = barcode ? { barcodeName: barcode.name, size: barcode.size } : {};

  // 3. The reader's plain-English reading of the abbreviation.
  if (line.product) {
    const match = await deps.matchName(line.product);
    if (match) return done(match, 'ai', extra);
  }

  // 4. Last resort: the printed text as-is.
  return done(await deps.matchName(line.description), 'text', extra);
}
