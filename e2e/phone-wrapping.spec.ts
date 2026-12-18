import { expect, test } from './fixtures.ts';

for (const locale of ['en', 'fr']) {
  test(`small phones keep print readings and controls aligned (${locale})`, async ({ page, printerId }) => {
    await page.addInitScript((language) => localStorage.setItem('locale', language), locale);
    await page.setViewportSize({ width: 320, height: 740 });
    for (const path of ['/', '/history', `/printer/${printerId}`, '/library']) {
      await page.goto('/#' + path);
      const library = path === '/library';
      const printer = path.startsWith('/printer/');
      await expect(page.locator(library ? '.tab-name' : '.job-meta').first()).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      for (const width of [320, 360, 375, 390]) {
        await page.setViewportSize({ width, height: 740 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        if (library) {
          const counts = await page.locator('.tabs .tab b').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
          expect(counts).toHaveLength(2);
          expect(counts[0]).toBe(counts[1]);
          continue;
        }
        const readings = page.locator('.job-meta:visible > span');
        await expect(readings.first()).toBeVisible();
        expect(await readings.evaluateAll((els) => els.every((el) =>
          el.clientHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight)),
        ))).toBe(true);
        if (printer) {
          for (const selector of ['.tray .swatch', '.tray .remain']) {
            const tops = await page.locator(selector).evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
            expect(tops).toHaveLength(4);
            expect(tops, `${selector} at ${width}px`).toEqual(Array(4).fill(tops[0]));
          }
          const sliders = await page.locator('.fan input').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().left));
          expect(new Set(sliders).size).toBe(1);
          expect(await page.locator('.fan span').evaluateAll((els) => els.every((el) => el.scrollWidth <= el.clientWidth))).toBe(true);
        }
      }
    }
  });
}
