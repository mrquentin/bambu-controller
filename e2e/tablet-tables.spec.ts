import { test, expect } from './fixtures.ts';
import type { Page } from '@playwright/test';

// Keep the sidebar open. A table can overrun its card even when the page fits.
async function checkWidths(page: Page, selector: string) {
  const row = page.locator(selector).first();
  await expect(row).toBeVisible();
  for (const width of [390, 768, 820, 1080, 1440, 3440]) {
    await page.setViewportSize({ width, height: 1024 });
    const fits = await row.evaluate((el) => {
      const card = el.closest('.card')!.getBoundingClientRect();
      return [el, ...el.querySelectorAll('button, select, a')].every((item) => {
        const rect = item.getBoundingClientRect();
        return !rect.width || (rect.left >= card.left && rect.right <= card.right);
      });
    });
    expect(fits, `${selector} at ${width}px`).toBe(true);
  }
}

test('library filenames remain readable on both file screens', async ({ page, printerId }) => {
  const name = 'Multiboard corner assembly - reinforced bracket - left side.gcode.3mf';
  await page.route('**/api/library?*', (route) =>
    route.fulfill({ json: [{ name, size: 4_000_000, modifiedAt: new Date().toISOString(), isDirectory: false }] }),
  );
  for (const path of ['/#/library', `/#/printer/${printerId}/files`]) {
    await page.goto(path);
    if (path.endsWith('/files')) await page.getByRole('button', { name: 'Library', exact: true }).click();
    const label = page.getByText(name, { exact: true });
    await expect(label).toBeVisible();
    await checkWidths(page, '.file-table tbody tr');
    for (const width of [768, 820]) {
      await page.setViewportSize({ width, height: 1024 });
      expect(await label.evaluate((el) => el.clientWidth)).toBeGreaterThan(250);
      expect(await label.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
    }
  }
});

test('history uses job cards in narrow panels and a table on desktop', async ({ page }) => {
  const job = { id: 1, task: 'Long bracket assembly', status: 'finished', startedAt: Date.now(), filaments: [], printerName: 'Printer' };
  await page.route('**/api/history?*', (route) => route.fulfill({ json: { jobs: [job], total: 1 } }));
  await page.goto('/#/history');
  for (const width of [390, 768, 820, 1080, 1440]) {
    await page.setViewportSize({ width, height: 1024 });
    await expect(page.locator(width <= 820 ? '.job-cards' : '.jobs').getByText(job.task)).toBeVisible();
  }
});

test('spool and account actions stay within their cards', async ({ page }) => {
  const spool = { id: 1, brand: 'Bambu Lab', name: 'PLA Basic', material: 'PLA', price: null, weightG: 1000, remainingG: 800, archivedAt: null };
  await page.route('**/api/spools', (route) => route.fulfill({ json: [spool] }));
  await page.goto('/#/filament');
  await checkWidths(page, '.spools tbody tr');

  const user = { id: 999, username: 'operator', role: 'operator', email: 'printer.operator@example.org', createdAt: Date.now(), twoFactor: true };
  await page.route('**/api/users', (route) => route.fulfill({ json: [user] }));
  await page.goto('/#/settings/users');
  await checkWidths(page, 'table.stacked tbody tr');
  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(page.locator('table.stacked tr').first()).toHaveCSS('display', 'grid');
  await page.locator('table.stacked select').click({ trial: true });
});
