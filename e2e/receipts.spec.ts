import { expect, test, type Page } from '@playwright/test';

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
}

async function signUp(page: Page, email: string, password = 'password123') {
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign up' }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/app/);
}

// A 1x1 transparent PNG — enough for fileToImage to produce a data URL.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

// The parse-receipt vision call is non-deterministic, so we stub it and exercise
// the real client flow: matching, the review form, saving a trip, and the trip
// showing up as actual spend. CORS preflight is answered too (cross-origin fn).
const CANNED_RECEIPT = {
  receipt: {
    store_name: 'Test Mart',
    purchased_on: null,
    total_cents: 1234,
    line_items: [
      { description: 'eggs', quantity: 1, unit: 'dozen', total_price_cents: 399, unit_price_cents: 399 },
      { description: 'milk', quantity: 1, unit: 'gal', total_price_cents: 835, unit_price_cents: 835 },
    ],
  },
};

test('scan a receipt (stubbed), save the trip, and see it as spend', async ({ page }) => {
  await signUp(page, uniqueEmail('receipt'));

  await page.route('**/functions/v1/parse-receipt', async (route) => {
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, x-client-info, apikey, content-type',
      'content-type': 'application/json',
    };
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 200, headers, body: 'ok' });
      return;
    }
    await route.fulfill({ status: 200, headers, body: JSON.stringify(CANNED_RECEIPT) });
  });

  await page.goto('/receipts');
  await expect(page.getByRole('heading', { name: 'Scan a receipt' })).toBeVisible();

  // Attach a photo via the real file-chooser (hidden input).
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByText('Choose photos').click(),
  ]);
  await chooser.setFiles({ name: 'receipt.png', mimeType: 'image/png', buffer: PNG_1X1 });

  await page.getByRole('button', { name: 'Scan receipt' }).click();

  // Review step: parsed store, lines, and prefilled total.
  await expect(page.getByRole('button', { name: 'Save trip' })).toBeVisible({ timeout: 15000 });
  await expect(page.getByText(/Read from/)).toContainText('Test Mart');
  await expect(page.getByText('eggs')).toBeVisible();
  await expect(page.getByLabel('Total ($)')).toHaveValue('12.34');

  await page.getByRole('button', { name: 'Save trip' }).click();

  // Confirmation + trip log (total shown; no store linked so just the date row).
  await expect(page.getByText(/Trip saved with 2 items/)).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('$12.34')).toBeVisible();

  // Shows up as actual spend on the spending page.
  await page.goto('/spending');
  await expect(page.getByText('$12.34').first()).toBeVisible({ timeout: 15000 });
});

// Smarter receipt reading (ADR 0023): a produce code decodes itself, the
// reader's plain-English reading matches an abbreviation, an unreadable line is
// flagged first — and the shopper's fix is remembered for the next receipt.
const ABBREVIATED_RECEIPT = {
  receipt: {
    store_name: 'Test Mart #42',
    purchased_on: null,
    total_cents: 1000,
    line_items: [
      { description: 'GV WHL MLK GAL', code: null, product: 'whole milk', package_size: '1 gal', confidence: 'high', quantity: 1, unit: null, total_price_cents: 348, unit_price_cents: null },
      { description: 'BNNS', code: '4011', product: 'banana', package_size: null, confidence: 'high', quantity: 2.1, unit: 'lb', total_price_cents: 124, unit_price_cents: 59 },
      { description: 'XQZ SHRP CHDR', code: null, product: null, package_size: null, confidence: 'low', quantity: 1, unit: null, total_price_cents: 528, unit_price_cents: null },
    ],
  },
};

test('reads receipt codes and abbreviations, and remembers a fix', async ({ page }) => {
  test.slow();
  await signUp(page, uniqueEmail('receiptsmart'));

  await page.route('**/functions/v1/parse-receipt', async (route) => {
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, x-client-info, apikey, content-type',
      'content-type': 'application/json',
    };
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 200, headers, body: 'ok' });
      return;
    }
    await route.fulfill({ status: 200, headers, body: JSON.stringify(ABBREVIATED_RECEIPT) });
  });

  async function scan() {
    await page.goto('/receipts');
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByText('Choose photos').click(),
    ]);
    await chooser.setFiles({ name: 'receipt.png', mimeType: 'image/png', buffer: PNG_1X1 });
    await page.getByRole('button', { name: 'Scan receipt' }).click();
    await expect(page.getByText('XQZ SHRP CHDR')).toBeVisible({ timeout: 15000 });
  }

  await scan();
  const rows = page.getByRole('listitem').filter({ has: page.getByPlaceholder('Match…') });
  // The unreadable line is first, flagged; the others say how they matched.
  await expect(rows.first()).toContainText('Needs a match');
  await expect(rows.first()).toContainText('XQZ SHRP CHDR');
  await expect(rows.filter({ hasText: 'BNNS' })).toContainText('Produce code');
  await expect(rows.filter({ hasText: 'GV WHL MLK GAL' })).toContainText('AI read');
  await expect(page.getByText('1 to check (listed first)')).toBeVisible();

  // Fix it, save — saving is the confirmation.
  const box = rows.first().getByPlaceholder('Match…');
  await box.fill('cheddar cheese');
  await page.getByRole('button', { name: /^cheddar cheese/ }).first().click();
  await page.getByRole('button', { name: 'Save trip' }).click();
  await expect(page.getByText(/Trip saved with 3 items/)).toBeVisible({ timeout: 15000 });

  // Next time the same line matches itself.
  await scan();
  const again = page
    .getByRole('listitem')
    .filter({ has: page.getByPlaceholder('Match…') })
    .filter({ hasText: 'XQZ SHRP CHDR' });
  await expect(again).toContainText('Remembered');
  await expect(again).toContainText('cheddar cheese');
});
