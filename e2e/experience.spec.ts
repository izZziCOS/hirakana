import type { Page } from '@playwright/test';
import { dayKey, expect, savedProgress, test } from './fixtures.ts';

const DAY = 86_400_000;
const VOWELS = ['あ', 'い', 'う', 'え', 'お'];

async function start(page: Page): Promise<void> {
  await page.goto('/');
  await page.locator('#continue-btn').click();
}

const statsOf = (ids: string[], box: number, due: number) =>
  Object.fromEntries(ids.map(id => [id, { correct: 4, wrong: 0, streak: 4, box, due, last: Date.now() - DAY }]));

// Notes the length of every recording that starts playing.
const listenIn = (page: Page) =>
  page.addInitScript(() => {
    const started: unknown[] = [];
    Object.assign(window, { started });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args: Parameters<typeof start>) {
      started.push(this.buffer?.duration);
      start.apply(this, args);
    };
  });
const played = (page: Page) => page.evaluate(() => (window as unknown as { started: number[] }).started.length);

test('the sound plays after an answer, unless it is turned off', async ({ page, seed }) => {
  await listenIn(page);
  await seed({ version: 13, settings: { rows: ['basic:Vowels'], mode: 'choose' } });
  await start(page);
  await expect(page.locator('#kana')).toHaveText('あ');
  expect(await played(page)).toBe(0);
  await page.locator('#choices .choice[data-value="a"]').click();
  await expect.poll(() => played(page)).toBe(1);
  await expect(page.locator('#kana')).not.toHaveText('あ');

  await page.locator('#settings-btn').click();
  await page.locator('#autoplay-select [data-value="off"]').click();
  await page.locator('#settings-close').click();
  await page.locator('#choices .choice').first().click();
  await expect(page.locator('#next-btn')).toBeVisible();
  await page.waitForTimeout(400);
  expect(await played(page)).toBe(1);
});

test('a kanji is asked without its reading, and showing it counts as a peek', async ({ page, seed }) => {
  await seed({
    version: 13,
    settings: { rows: ['k5:N5 · 1–30'], script: 'both' },
    stats: statsOf(['日'], 5, Date.now() - 1000),
  });
  await start(page);
  await expect(page.locator('#kana')).toHaveText('日');
  await page.getByRole('button', { name: 'Show reading · counts as a peek' }).click();
  await expect(page.locator('#kana')).toHaveText('日ニチ');
  await expect(page.locator('#reading-btn')).toBeHidden();
  await page.locator('#answer-input').fill('nichi');
  await page.locator('#answer-input').press('Enter');
  await expect(page.locator('#feedback')).toContainText('You peeked');
});

test('in Meaning the reading is a free hint', async ({ page, seed }) => {
  await seed({
    version: 13,
    settings: { rows: ['k5:N5 · 1–30'], script: 'both', direction: 'meaning' },
    stats: statsOf(['meaning:日'], 5, Date.now() - 1000),
  });
  await start(page);
  await page.getByRole('button', { name: 'Show reading', exact: true }).click();
  await expect(page.locator('#kana')).toHaveText('日ニチ');
  await page.locator('#answer-input').fill('day');
  await page.locator('#answer-input').press('Enter');
  await expect(page.locator('#feedback')).toContainText('Correct!');
});

test('cards still being learned can be finished without waiting', async ({ page, seed }) => {
  await seed({
    version: 13,
    settings: { rows: ['basic:Vowels'], newPerDay: 5 },
    stats: statsOf(VOWELS, 2, Date.now() + 9 * 60_000),
    days: { [dayKey()]: { answers: 5, learned: 5, scored: 5, correct: 5 } },
  });
  await start(page);
  await page.getByRole('button', { name: 'Finish them now' }).click();
  await expect(page.locator('#card-badge')).toHaveText('Review');
  await expect(page.locator('#session')).toContainText('Due 5');
});

test('the break ends by itself when the cards are back', async ({ page, seed }) => {
  await seed({
    version: 13,
    settings: { rows: ['basic:Vowels'], newPerDay: 5 },
    stats: statsOf(VOWELS, 2, Date.now() + 5000),
    days: { [dayKey()]: { answers: 5, learned: 5, scored: 5, correct: 5 } },
  });
  await start(page);
  await expect(page.getByRole('heading', { name: 'Take a break' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '5 cards are ready' })).toBeVisible({ timeout: 10_000 });
  await page.locator('#done').getByRole('button', { name: 'Continue' }).click();
  await expect(page.locator('#card-badge')).toHaveText('Review');
});

test('a finished set suggests what to learn next and starts it', async ({ page, seed }) => {
  await seed({
    version: 13,
    settings: { rows: ['basic:Vowels'] },
    stats: statsOf(VOWELS, 6, Date.now() + 5 * DAY),
  });
  await start(page);
  await expect(page.getByRole('heading', { name: 'What’s next' })).toBeVisible();
  await expect(page.locator('.next-option strong')).toHaveText([
    'The rest of Basic',
    'Dakuten',
    'Katakana',
    'Everyday words',
  ]);
  await page.locator('.next-option', { hasText: 'Dakuten' }).click();
  await expect(page.locator('#kana')).toHaveText('が');
  await expect.poll(async () => (await savedProgress(page)).settings).toMatchObject({ script: 'hiragana' });
});
