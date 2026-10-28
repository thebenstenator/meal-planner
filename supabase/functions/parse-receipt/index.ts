// parse-receipt Edge Function (Deno). Slice 12; reading upgraded in ADR 0023.
// Sends grocery receipt photos to Claude vision and returns strict, Zod-validated
// JSON: store, date, total, and a line item per purchased product. Receipts
// print abbreviations and codes rather than names, so each line also carries
// the printed code (UPC / produce PLU / store item number), a plain-English
// reading of what the product is, and how sure the reader is — the client
// resolves codes and remembered lines itself, then matches on the reading.
//
// Optional hints (the store, and the shopper's list) help decode abbreviations.
// The Anthropic API key never leaves the server. Per-household monthly rate
// limiting via consume_ai_credit (same meter as the other AI features).
//
// Env: ANTHROPIC_API_KEY (secret), optional RECEIPT_PARSE_MODEL (default
// claude-opus-5). SUPABASE_URL / SUPABASE_ANON_KEY are injected by the platform.
import Anthropic from 'npm:@anthropic-ai/sdk';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { z } from 'npm:zod@3.23.8';

const MODEL = Deno.env.get('RECEIPT_PARSE_MODEL') ?? 'claude-opus-5';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const lineItemSchema = z.object({
  description: z.string(),
  code: z.string().nullable(),
  product: z.string().nullable(),
  package_size: z.string().nullable(),
  confidence: z.enum(['high', 'medium', 'low']),
  quantity: z.number().nullable(),
  unit: z.string().nullable(),
  total_price_cents: z.number().int().nullable(),
  unit_price_cents: z.number().int().nullable(),
});

const receiptSchema = z.object({
  store_name: z.string().nullable(),
  purchased_on: z.string().nullable(),
  total_cents: z.number().int().nullable(),
  line_items: z.array(lineItemSchema),
});

const nullable = (type: string) => ({ type: [type, 'null'] });

const RECEIPT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    store_name: nullable('string'),
    purchased_on: nullable('string'),
    total_cents: nullable('integer'),
    line_items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          description: { type: 'string' },
          code: nullable('string'),
          product: nullable('string'),
          package_size: nullable('string'),
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          quantity: nullable('number'),
          unit: nullable('string'),
          total_price_cents: nullable('integer'),
          unit_price_cents: nullable('integer'),
        },
        required: [
          'description',
          'code',
          'product',
          'package_size',
          'confidence',
          'quantity',
          'unit',
          'total_price_cents',
          'unit_price_cents',
        ],
      },
    },
  },
  required: ['store_name', 'purchased_on', 'total_cents', 'line_items'],
};

const SYSTEM_PROMPT = `You read grocery receipts for a meal-planning app. Receipts print abbreviations and codes, not product names; your job is to work out what each line actually is.

Receipt-level fields:
- store_name: the store/merchant, or null.
- purchased_on: the purchase date as YYYY-MM-DD, or null if not shown.
- total_cents: the grand total the customer paid, in integer cents (e.g. $42.17 -> 4217), or null.

line_items: ONE entry per purchased product. Exclude subtotals, tax, totals, discounts, coupons and loyalty savings, bag fees, deposits, and payment/change lines. A weighed item's extra line ("1.34 lb @ $1.99/lb") belongs to the item above it, not its own entry.
- description: the line text as printed (fix obvious OCR garble only).
- code: the digits printed with the line, if any — a product barcode number (UPC), a 4–5 digit produce code (PLU), or the store's own item number. Digits only. null if none.
- product: what the item is, as a home cook would write it on a shopping list — generic, no brand, no size (e.g. "GV WHL MLK GAL" -> "whole milk", "KS ORG BNLS CHKN BRST" -> "boneless skinless chicken breast", "BNNS" -> "banana"). Decode store-brand prefixes (GV = Great Value, KS = Kirkland Signature, ST = Simple Truth, etc.) and common abbreviations. For a non-food item, describe it plainly ("paper towels"). null only if you genuinely can't tell.
- package_size: the package size if the line shows or clearly implies one ("1 gal", "16 oz", "5 lb"), else null.
- confidence: how sure you are of product — high (unambiguous), medium (a reasonable reading), low (a guess).
- quantity / unit: the count or weight bought if shown ("2", "1.34" with unit "lb"), else null.
- total_price_cents: the line's total price in integer cents, or null.
- unit_price_cents: the per-unit price in integer cents if shown ("$1.99/lb" -> 199), or null.

If the shopper's list is given, use it to decode ambiguous abbreviations — but only when a line plausibly is that item. Never invent lines that aren't on the receipt.
All money is integer cents. Return only the structured object.`;

interface ImageInput {
  media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  data: string;
}

interface Hints {
  store_name?: string | null;
  expected_items?: string[];
}

async function readReceipt(images: ImageInput[], hints: Hints): Promise<z.infer<typeof receiptSchema>> {
  const client = new Anthropic();
  const context: string[] = [];
  if (hints.store_name) context.push(`The shopper says this is from: ${hints.store_name}.`);
  if (hints.expected_items && hints.expected_items.length > 0) {
    context.push(`The shopper's list for this trip: ${hints.expected_items.join(', ')}.`);
  }

  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: {
      effort: 'medium',
      format: { type: 'json_schema', schema: RECEIPT_JSON_SCHEMA },
    },
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [
          ...images.map((img) => ({
            type: 'image' as const,
            source: { type: 'base64' as const, media_type: img.media_type, data: img.data },
          })),
          {
            type: 'text' as const,
            text: [...context, 'Read this receipt.'].join('\n'),
          },
        ],
      },
    ],
  });
  if (response.stop_reason === 'refusal') throw new Error('Model declined the request');
  const text = response.content.find((b) => b.type === 'text');
  if (!text || text.type !== 'text') throw new Error('No text content in model response');
  return receiptSchema.parse(JSON.parse(text.text));
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });

  try {
    const { images, household_id, hints } = await req.json();
    if (!Array.isArray(images) || images.length === 0 || !household_id) {
      return json({ error: 'images and household_id are required' }, 400);
    }
    if (images.length > 6) {
      return json({ error: 'At most 6 images per receipt' }, 400);
    }
    const safeHints: Hints = {
      store_name: typeof hints?.store_name === 'string' ? hints.store_name.slice(0, 100) : null,
      expected_items: Array.isArray(hints?.expected_items)
        ? hints.expected_items
            .filter((s: unknown): s is string => typeof s === 'string')
            .map((s: string) => s.slice(0, 80))
            .slice(0, 100)
        : [],
    };

    // Rate limit (and implicitly verify household membership) via the caller's JWT.
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } },
    );
    const { data: remaining, error: rlError } = await supabase.rpc('consume_ai_credit', {
      p_household_id: household_id,
      p_source: 'parse-receipt',
    });
    if (rlError) return json({ error: rlError.message }, 403);
    if (remaining === -1) {
      return json({ error: 'Monthly AI limit reached', limitReached: true }, 429);
    }

    let parsed: z.infer<typeof receiptSchema> | null = null;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        parsed = await readReceipt(images as ImageInput[], safeHints);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr || !parsed) {
      console.error('parse-receipt failed:', lastErr);
      return json({ error: 'Could not read that receipt', fallback: true }, 502);
    }

    return json({ receipt: parsed, creditsRemaining: remaining });
  } catch (err) {
    console.error('parse-receipt error:', err);
    return json({ error: 'Unexpected error', fallback: true }, 500);
  }
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'content-type': 'application/json' },
  });
}
