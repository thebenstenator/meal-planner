// Pure helpers for decoding receipt lines (ADR 0023): keys for remembered
// lines, what kind of code a line printed, the standard produce (PLU) codes,
// and the barcode forms worth trying for a printed UPC.

/** A store name as a stable key: "WAL-MART Supercenter #1234" → "wal mart supercenter". */
export function storeKey(name: string | null | undefined): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/#\s*\d+/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** A receipt description as a stable key: "GV WHL MLK  GAL." → "gv whl mlk gal". */
export function textKey(description: string): string {
  return description
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export type CodeKind = 'upc' | 'plu' | 'store';

/**
 * What a printed code is. 4–5 digits starting 3/4 (or 9 + 4 digits, organic)
 * is a produce PLU; 8, 11, 12, 13 or 14 digits is a product barcode (UPC/EAN —
 * some stores print it without its check digit); anything else is the store's
 * own number (a Target DPCI, a Costco item number), which only memory can decode.
 */
export function classifyCode(code: string): CodeKind | null {
  const digits = code.replace(/\D/g, '');
  if (digits.length === 0) return null;
  if (/^[34]\d{3}$/.test(digits) || /^9[34]\d{3}$/.test(digits)) return 'plu';
  if ([8, 11, 12, 13, 14].includes(digits.length)) return 'upc';
  return 'store';
}

/** The GS1 check digit for a code body (UPC-A/EAN-13 weighting). */
function checkDigit(body: string): string {
  let sum = 0;
  const digits = body.split('').reverse();
  digits.forEach((d, i) => {
    sum += Number(d) * (i % 2 === 0 ? 3 : 1);
  });
  return String((10 - (sum % 10)) % 10);
}

/**
 * Barcode forms worth looking up for a printed UPC, most likely first. Stores
 * often drop the check digit (11 digits) or print a leading 0 instead of it
 * (Walmart's 12 digits); a real 12/13-digit code is tried as printed first.
 */
export function upcCandidates(code: string): string[] {
  const d = code.replace(/\D/g, '');
  const out: string[] = [];
  const add = (c: string) => {
    if (!out.includes(c)) out.push(c);
  };
  if (d.length === 11) add(d + checkDigit(d));
  if (d.length === 12 || d.length === 13 || d.length === 8 || d.length === 14) add(d);
  if (d.length === 12 && d.startsWith('0')) add(d.slice(1) + checkDigit(d.slice(1)));
  return out.slice(0, 3);
}

/**
 * Standard produce PLU codes (IFPS) → our shared ingredient names. Only the
 * common ones we're sure of; anything else falls through to the AI reading.
 * Organic codes are the same item with a leading 9 (94011 = organic banana).
 */
const PLU: Record<string, string> = {
  '4011': 'banana',
  '4048': 'lime',
  '4053': 'lemon',
  '4958': 'lemon',
  '4046': 'avocado',
  '4225': 'avocado',
  '4770': 'avocado',
  '4022': 'grapes',
  '4023': 'grapes',
  '4030': 'kiwi',
  '4060': 'broccoli',
  '4062': 'cucumber',
  '4065': 'green bell pepper',
  '4688': 'red bell pepper',
  '4689': 'yellow bell pepper',
  '4068': 'green onion',
  '4069': 'green cabbage',
  '4070': 'celery',
  '4072': 'potato',
  '4073': 'potato',
  '4082': 'red onion',
  '4093': 'yellow onion',
  '4166': 'yellow onion',
  '4663': 'white onion',
  '4608': 'garlic',
  '4612': 'ginger',
  '4087': 'tomato',
  '4664': 'tomato',
  '4131': 'apple',
  '4133': 'apple',
  '4017': 'apple',
  '3283': 'apple',
  '4012': 'orange',
  '3107': 'orange',
  '4430': 'pineapple',
  '4051': 'mango',
  '4032': 'watermelon',
  '4050': 'cantaloupe',
  '4034': 'honeydew melon',
  '4044': 'peach',
  '4409': 'pear',
  '4025': 'pear',
  '4067': 'zucchini',
  '4081': 'eggplant',
  '4078': 'corn',
  '4562': 'carrot',
  '4693': 'jalapeno',
  '4061': 'iceberg lettuce',
  '4640': 'romaine lettuce',
  '4889': 'fresh cilantro',
  '4066': 'green beans',
};

/** The ingredient name for a produce PLU (organic included), or null. */
export function pluName(code: string): string | null {
  const d = code.replace(/\D/g, '');
  const base = d.length === 5 && d.startsWith('9') ? d.slice(1) : d;
  return PLU[base] ?? null;
}
