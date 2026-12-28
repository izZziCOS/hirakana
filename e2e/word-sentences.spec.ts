import type { Page } from '@playwright/test';
import { expect, openApp, test } from './fixtures.ts';

const examples = '#dialog-body .grammar-examples li';

// The sentences load after everything else, so a card opened straight away may not have them yet.
async function openWithSentences(page: Page, word: string): Promise<void> {
  await expect(async () => {
    if (await page.locator('#dialog-close').isVisible()) await page.locator('#dialog-close').click();
    if (await page.locator('#search-close').isVisible()) await page.locator('#search-close').click();
    await page.locator('#search-btn').click();
    await page.locator('#search-input').fill(word);
    await page.locator('.search-result').first().click();
    await expect(page.locator(examples).first()).toBeVisible({ timeout: 500 });
  }).toPass();
}

test('a word card shows example sentences with readings and a translation', async ({ page }) => {
  await openApp(page);
  // None of the app's own reading sentences use 靴下.
  await openWithSentences(page, '靴下');
  const first = page.locator(examples).first();
  await expect(first).toContainText('靴下');
  await expect(first.locator('rt', { hasText: 'くつした' })).toBeVisible();
  await expect(first.locator('.muted')).toContainText('socks');
});

test.describe('offline', () => {
  test.use({ serviceWorkers: 'allow' });

  test('the sentences are there offline too, and their long list of authors is not', async ({ page, context }) => {
    await openApp(page);
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise(resolve =>
          navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }),
        );
      }
    });
    const kept = await page.evaluate(async () => {
      const names = await caches.keys();
      const requests = await Promise.all(names.map(async name => (await caches.open(name)).keys()));
      return requests.flat().map(request => new URL(request.url).pathname);
    });
    expect(kept.filter(path => path.includes('word-sentences-data'))).toHaveLength(1);
    expect(kept.filter(path => path.startsWith('/sentences/'))).toEqual([]);

    await context.setOffline(true);
    await page.reload();
    await openWithSentences(page, '靴下');
    await context.setOffline(false);
  });
});

test('the credits lead to the authors', async ({ page }) => {
  await openApp(page);
  const href = await page.getByRole('link', { name: 'list of authors', includeHidden: true }).getAttribute('href');
  expect((await page.request.get(`/${href}`)).ok()).toBe(true);
  expect(await (await page.request.get('/sentences/SOURCES.tsv')).text()).toContain('japanese author');
});
