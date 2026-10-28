import { describe, expect, it } from 'vitest';

import {
  classifyCode,
  pluName,
  storeKey,
  textKey,
  upcCandidates,
} from '@/features/receipts/line-codes';

describe('keys', () => {
  it('normalises store names, dropping store numbers', () => {
    expect(storeKey('WAL-MART Supercenter #1234')).toBe('wal mart supercenter');
    expect(storeKey(null)).toBe('');
  });

  it('normalises line text', () => {
    expect(textKey('GV WHL MLK  GAL.')).toBe('gv whl mlk gal');
  });
});

describe('classifyCode', () => {
  it('tells produce codes, barcodes and store numbers apart', () => {
    expect(classifyCode('4011')).toBe('plu');
    expect(classifyCode('94011')).toBe('plu');
    expect(classifyCode('007874213018')).toBe('upc');
    expect(classifyCode('78742130181')).toBe('upc');
    expect(classifyCode('071-03-0412')).toBe('store'); // a Target DPCI
    expect(classifyCode('')).toBeNull();
  });
});

describe('upcCandidates', () => {
  it('restores a dropped check digit', () => {
    // 03600029145 + check digit 2 = the UPC-A 036000291452.
    expect(upcCandidates('03600029145')).toEqual(['036000291452']);
  });

  it('tries a 12-digit code as printed, then as a leading-zero print without its check digit', () => {
    expect(upcCandidates('003600029145')).toEqual(['003600029145', '036000291452']);
  });

  it('passes a full EAN-13 through', () => {
    expect(upcCandidates('5000112548167')).toEqual(['5000112548167']);
  });
});

describe('pluName', () => {
  it('maps standard produce codes, organic included', () => {
    expect(pluName('4011')).toBe('banana');
    expect(pluName('94011')).toBe('banana');
    expect(pluName('4999')).toBeNull();
  });
});
