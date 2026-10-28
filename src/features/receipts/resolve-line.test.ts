import { describe, expect, it } from 'vitest';

import { resolveLine, type ReadLine, type ResolveDeps } from '@/features/receipts/resolve-line';

const CATALOG: Record<string, string> = {
  banana: 'c-banana',
  'whole milk': 'c-milk',
  'great value whole milk': 'c-milk',
  'cheddar cheese': 'c-cheddar',
};

function deps(over: Partial<ResolveDeps> = {}): ResolveDeps {
  return {
    remembered: { get: () => null },
    matchName: async (name) => {
      const id = CATALOG[name.toLowerCase()];
      return id ? { id, name: name.toLowerCase() } : null;
    },
    lookupBarcode: async () => null,
    ...over,
  };
}

function line(over: Partial<ReadLine>): ReadLine {
  return { description: 'GV WHL MLK GAL', code: null, product: null, confidence: null, ...over };
}

describe('resolveLine', () => {
  it('uses a remembered line before anything else, and trusts it', async () => {
    const r = await resolveLine(line({ product: 'cheddar cheese' }), 'Walmart #12', deps({
      remembered: {
        get: (store, key) =>
          store === 'walmart' && key === 'text:gv whl mlk gal' ? { id: 'c-milk', name: 'whole milk' } : null,
      },
    }));
    expect(r).toMatchObject({ canonicalId: 'c-milk', source: 'remembered', needsReview: false });
  });

  it('falls back to a line remembered at any store', async () => {
    const r = await resolveLine(line({ code: '4011' }), 'Kroger', deps({
      remembered: { get: (store, key) => (store === '' && key === 'code:4011' ? { id: 'c-banana', name: 'banana' } : null) },
    }));
    expect(r.source).toBe('remembered');
  });

  it('decodes a produce PLU without asking anyone', async () => {
    const r = await resolveLine(line({ description: 'BANANAS', code: '94011' }), null, deps());
    expect(r).toMatchObject({ canonicalId: 'c-banana', source: 'produce', needsReview: false });
  });

  it('looks up a printed barcode, trying the dropped-check-digit form, and keeps its size', async () => {
    const tried: string[] = [];
    const r = await resolveLine(line({ code: '07874235186' }), null, deps({
      lookupBarcode: async (code) => {
        tried.push(code);
        return code.length === 12 ? { name: 'Great Value Whole Milk', size: { quantity: 1, unit: 'gal' } } : null;
      },
    }));
    expect(tried[0]).toHaveLength(12);
    expect(r).toMatchObject({ canonicalId: 'c-milk', source: 'barcode', size: { quantity: 1, unit: 'gal' } });
  });

  it('uses the AI reading of an abbreviation, flagging it unless the reader was sure', async () => {
    const sure = await resolveLine(line({ product: 'whole milk', confidence: 'high' }), null, deps());
    expect(sure).toMatchObject({ canonicalId: 'c-milk', source: 'ai', needsReview: false });
    const unsure = await resolveLine(line({ product: 'whole milk', confidence: 'medium' }), null, deps());
    expect(unsure.needsReview).toBe(true);
  });

  it('keeps a barcode’s product name for review even when it doesn’t match an ingredient', async () => {
    const r = await resolveLine(line({ code: '036000291452' }), null, deps({
      lookupBarcode: async () => ({ name: 'Kleenex Tissues', size: null }),
    }));
    expect(r).toMatchObject({ canonicalId: null, barcodeName: 'Kleenex Tissues', needsReview: true });
  });

  it('flags a line nothing could read', async () => {
    const r = await resolveLine(line({ description: 'MISC 0045' }), null, deps());
    expect(r).toMatchObject({ canonicalId: null, source: null, needsReview: true });
  });
});
