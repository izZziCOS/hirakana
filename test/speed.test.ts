import assert from 'node:assert/strict';
import test from 'node:test';
import { registerDecks } from '../src/decks.ts';
import { getKana, KANA } from '../src/kana.ts';
import { loadKanji } from '../src/kanji-loader.ts';
import { milestonesOf } from '../src/milestones.ts';
import { opensWords } from '../src/reading.ts';
import { DAY, pickEntry } from '../src/schedule.ts';
import { newSession, practiceEntries, practiceKeys, todaySummary } from '../src/session.ts';
import { defaultState, recordAnswer, setSaved, setSuspended, updateDeck, updateSettings } from '../src/state.ts';
import type { Deck, Stat, State } from '../src/types.ts';
import { keepLast } from '../src/util.ts';

// Counting and choosing go over a list of cards that is kept between answers. These check that it is kept, and that it
// is made again whenever it should be.

const NOW = new Date(2026, 0, 10, 12).getTime();
const stat = (box: number, due = NOW + DAY): Stat => ({ correct: 3, wrong: 0, streak: 3, box, due, last: NOW - DAY });
const vowels = (): State => updateSettings(defaultState(), { rows: ['basic:Vowels'] }, NOW);
const answer = (state: State, id: string, direction: 'read' | 'recall' = 'read'): State =>
  recordAnswer(state, { item: getKana(id), direction, outcome: 'correct', given: 'a', ms: 1000, now: NOW, run: 1 });

test('keepLast works a result out again only when what it was made from changes', () => {
  let made = 0;
  let version = 0;
  const sum = keepLast(
    (a: number, b: number) => {
      made++;
      return a + b;
    },
    () => version,
  );
  assert.deepEqual([sum(1, 2), sum(1, 2), made], [3, 3, 1]);
  assert.deepEqual([sum(1, 3), made], [4, 2]);
  version++;
  assert.deepEqual([sum(1, 3), made], [4, 3]);
});

test('answering keeps the list of cards, and the counts still follow the answer', () => {
  const before = vowels();
  const after = answer(before, 'あ');
  assert.equal(practiceEntries(after), practiceEntries(before), 'the very same list');
  assert.equal(todaySummary(before, newSession(), NOW).due, 0);
  assert.equal(todaySummary(after, newSession(), NOW + DAY).due, 1);
});

test('the list of cards follows suspending, saving, the rows, the script and the direction', () => {
  const state = vowels();
  const keys = practiceKeys(state);
  const suspended = setSuspended(state, 'あ', true, NOW);
  assert.deepEqual(
    practiceKeys(suspended),
    keys.filter(key => key !== 'あ'),
  );
  assert.deepEqual(practiceKeys(setSuspended(suspended, 'あ', false, NOW + 1)), keys);

  const saved = setSaved(state, 'やま', true, NOW);
  assert.deepEqual(practiceKeys(saved), ['やま', ...keys]);
  assert.deepEqual(practiceKeys(setSaved(saved, 'やま', false, NOW + 1)), keys);

  assert.ok(practiceKeys(updateSettings(state, { rows: ['basic:K-row'] })).includes('か'));
  assert.ok(practiceKeys(updateSettings(state, { script: 'katakana' })).includes('ア'));
  assert.ok(practiceKeys(updateSettings(state, { direction: 'recall' })).includes('recall:あ'));
});

test('mixed practice takes up a direction as soon as it has been used', () => {
  const mixed = updateSettings(vowels(), { direction: 'mixed' }, NOW);
  assert.ok(!practiceKeys(mixed).includes('recall:い'));
  assert.ok(practiceKeys(answer(mixed, 'あ', 'recall')).includes('recall:い'));
});

test('a deck updated to as many words as before is listed with its new words', () => {
  const deck = (kana: string): Deck => ({
    id: 'pets',
    name: 'Pets',
    words: [{ kana, meaning: 'pet' }],
    addedAt: NOW,
    updatedAt: NOW,
  });
  const state = { ...updateSettings(defaultState(), { rows: ['custom:pets'] }, NOW), decks: [deck('ねこ')] };
  const kanaOf = (from: State) => practiceEntries(from).map(entry => entry.item.kana);
  registerDecks(state.decks);
  const count = KANA.length;
  assert.deepEqual(kanaOf(state), ['ねこ']);
  const updated = updateDeck(state, 'pets', [{ kana: 'いぬ', meaning: 'dog' }], NOW + 1);
  registerDecks(updated.decks);
  assert.equal(KANA.length, count);
  assert.deepEqual(kanaOf(updated), ['いぬ']);
  registerDecks([]);
  assert.deepEqual(kanaOf(updated), []);
});

test('the reviews due soonest come up, the first listed of those due together', () => {
  const ids = ['あ', 'い', 'う', 'え', 'お'];
  const entries = ids.map(id => ({ item: getKana(id), direction: 'read' as const }));
  const due = [5, 1, 3, 1, 3].map(hours => stat(5, NOW - 10 * DAY + hours * 1000));
  const stats = Object.fromEntries(ids.map((id, i) => [id, due[i] ?? stat(5)]));
  const picked = [0, 0.4, 0.9].map(roll => pickEntry({ entries, stats, now: NOW, random: () => roll })?.item.id);
  assert.deepEqual(picked, ['い', 'え', 'う']);
});

test('only kana, and words that teach the small っ, make more words readable', () => {
  const known = (id: string) => opensWords({ [id]: stat(1) }, { [id]: stat(2) }, getKana(id));
  assert.ok(known('あ') && known('きゃ') && known('きって'));
  assert.ok(!known('やま'));
  assert.ok(!opensWords({ あ: stat(2) }, { あ: stat(3) }, getKana('あ')), 'it was known already');
  assert.ok(!opensWords({ あ: stat(2) }, { あ: stat(1) }, getKana('あ')), 'forgetting it opens nothing');
  assert.deepEqual(milestonesOf({ あ: stat(2) }, { あ: stat(3) }, getKana('あ'), 'read'), []);
});

// Last, as the kanji stay loaded.
test('the kanji join the list once they have loaded', async () => {
  const state = updateSettings(defaultState(), { rows: ['basic:Vowels', 'k5:N5 · 1–30'] }, NOW);
  assert.equal(practiceEntries(state).length, 5);
  await loadKanji();
  assert.equal(practiceEntries(state).length, 35);
});
