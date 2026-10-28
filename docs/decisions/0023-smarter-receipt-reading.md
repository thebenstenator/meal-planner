# 0023 — Smarter receipt reading

Status: accepted · Date: 2026-10-28 · Builds on: Slice 12 receipts, 0016

Receipts print abbreviations and codes, not product names ("GV WHL MLK GAL",
"BNNS 4011", a Target DPCI). The reader used to copy each line's text and the
client fuzzy-matched that text against ingredient names, which mostly failed.
Fixes weren't remembered, so the same lines failed on every trip.

## The receipt's own barcode doesn't help

The barcode or QR at the bottom of a receipt encodes the *transaction* (store,
register, receipt number) for returns. It doesn't list the items, and the
store's lookup isn't public. The useful codes are the ones printed **on each
line**: product barcodes (Walmart prints the UPC, usually without its check
digit), standard produce PLUs, and stores' internal item numbers.

## Reading: what each line is, not just what it says

`parse-receipt` now returns, per line, the printed text, the printed `code`,
a plain-English `product` reading ("whole milk": generic, no brand or size), a
`package_size` when the line implies one, and a `confidence`. It's given hints
when it has them: the store, and the items on the shopper's list (Finish trip).
Those help decode store-brand prefixes and abbreviations; the prompt forbids
inventing lines. Default model is `claude-opus-5` at medium effort, with the
refusal fallback enabled. `RECEIPT_PARSE_MODEL` overrides it. Receipt scanning
is premium and was already metered.

## Resolving: the most reliable evidence first

`resolveLine` records which source decided each line:

1. **Remembered**: this household confirmed this exact line before, keyed by
   its printed code or its normalised text, at this store first, then at any
   store (`receipt_line_alias`).
2. **Produce code**: a bundled table of common standard PLUs (organic `9xxxx`
   included). Only codes we're sure of.
3. **Barcode**: Open Food Facts lookup, trying the forms stores print (a dropped
   check digit restored, Walmart's leading-zero form). Its package size fills in
   what was bought, so price history gets real sizes.
4. **AI read**: match on the reader's plain-English reading.
5. **Text match**: the printed text as a last resort.

A line needs review when nothing matched, when only the text matched, or when
the AI reading wasn't high confidence.

## Learning: saving is the confirmation

Saving a trip remembers what each receipt line was, keyed by code and text, at
the store and in general. Correcting a line overwrites the old answer. In
Finish trip, a line paired with a list item by name takes that item's
ingredient, so it's remembered and records a price too. Memory is per household
for now. Pooling chain-wide abbreviations across households (sharing only text
→ ingredient, never prices or who bought what) is a possible later step.

## Review

Both review screens show each line's reading, the printed text and code, and a
badge for how it matched ("Remembered", "Produce code", "Barcode", "AI read",
"Text match", "Needs a match"). Lines that need a look are listed first, and
the match box is where a fix gets taught. The Finish trip dialog was reworked
at the same time. It has a headed "Scan your receipt" section that says what
scanning does, photo buttons labelled for the receipt, thumbnails you can
remove, "or enter the total yourself", and a clear Log trip / Cancel footer.
Review now groups the trip into "On your list" (prices, plus "tick it off" for
missed items) and "Not on your list" (reading, fix, price, add to pantry).
