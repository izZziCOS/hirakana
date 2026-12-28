import assert from 'node:assert/strict';
import test from 'node:test';
import { buildChoices, isCorrectAnswer } from '../src/choices.ts';
import '../src/kanji.ts';
import { findKana, getKana, isWord, KANA } from '../src/kana.ts';
import { editDistance, meansSame } from '../src/meanings.ts';
import { DAY, HOUR, LEARN_AHEAD, MINUTE, nextLearningBatch, REVIEW_BOX } from '../src/schedule.ts';
import {
  chooseNext,
  finishIntro,
  finishNow,
  learningBatch,
  newSession,
  showCard,
  submitAnswer,
} from '../src/session.ts';
import { kindOf, mostAlike } from '../src/similar.ts';
import { defaultState, markKnown, migrateState, updateSettings } from '../src/state.ts';
import { suggestions } from '../src/suggestions.ts';
import type { Settings, Stat, State } from '../src/types.ts';
import { toMarkup } from '../src/ui/html.ts';
import { doneScreen } from '../src/ui/practice/summary.ts';

const NOW = new Date(2026, 0, 10, 12).getTime();
const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const stat = (box: number, due: number, changes: Partial<Stat> = {}): Stat => ({
  correct: 1,
  wrong: 0,
  streak: 1,
  box,
  due,
  last: NOW,
  ...changes,
});
const typed = (kana: string, answer: string) => isCorrectAnswer(getKana(kana), 'meaning', answer);

// Answers everything right, taking this long each time, until there is nothing left to show.
function sitting(ms: number, settings: Partial<Settings> = {}): { state: State; answers: number; status: string } {
  let state = updateSettings(defaultState(), settings);
  let session = newSession();
  let now = NOW;
  for (let answers = 0; answers < 200;) {
    const step = chooseNext(state, session, { now });
    if (step.status !== 'card') return { state, answers, status: step.status };
    session = showCard(session, step, now);
    now += ms;
    const result = step.intro
      ? finishIntro(state, session, now)
      : submitAnswer(state, session, step.item.romaji, { now, clock: now });
    assert.ok(result);
    ({ state, session } = result);
    if (!step.intro) answers++;
  }
  return { state, answers: 200, status: 'stuck' };
}

test('a beginner who is always slow still gets through the day’s new cards', () => {
  for (const settings of [{}, { mode: 'choose' as const }]) {
    const { state, answers, status } = sitting(12_000, settings);
    assert.equal(status, 'done');
    assert.equal(Object.keys(state.stats).length, state.settings.newPerDay);
    assert.ok(answers < 40, `${answers} answers`);
  }
});

test('speed counts once a card has reached its reviews', () => {
  const answerSlowly = (box: number) => {
    const state = { ...defaultState(), stats: { あ: stat(box, NOW - 1, { last: NOW - DAY }) } };
    const step = { status: 'card', item: getKana('あ'), kind: 'review', direction: 'read', choices: [], intro: false };
    const session = showCard(newSession(), step as Parameters<typeof showCard>[1], 0);
    return submitAnswer(state, session, 'a', { now: NOW, clock: 30_000 })?.outcome;
  };
  assert.equal(answerSlowly(REVIEW_BOX - 1), 'correct');
  assert.equal(answerSlowly(REVIEW_BOX), 'slow');
});

test('cards on their first steps are waited for as a batch, and can be finished early', () => {
  const stats = {
    あ: stat(2, NOW + 7 * MINUTE),
    い: stat(2, NOW + 10 * MINUTE),
    う: stat(3, NOW + 50 * MINUTE),
    え: stat(REVIEW_BOX, NOW + 5 * MINUTE),
    お: stat(2, NOW - 1),
  };
  const batch = nextLearningBatch(stats, Object.keys(stats), NOW);
  assert.deepEqual(batch, { keys: ['あ', 'い'], readyAt: NOW + 10 * MINUTE });
  assert.equal(nextLearningBatch({ あ: stat(3, NOW + 2 * HOUR) }, ['あ'], NOW), null);
  assert.equal(nextLearningBatch({}, ['あ'], NOW), null);

  const state = { ...updateSettings(defaultState(), { rows: ['basic:Vowels'] }), stats };
  const early = finishNow(state, NOW);
  assert.deepEqual([early.stats['あ']?.due, early.stats['い']?.due], [NOW, NOW]);
  assert.equal(early.stats['あ']?.moved, NOW, 'so syncing passes it on');
  assert.equal(early.stats['う']?.due, stats.う.due);
  assert.equal(early.stats['え']?.due, stats.え.due);
  assert.equal(finishNow(early, NOW).stats['う']?.due, NOW, 'then the next batch');
});

test('the done screen says it is a break while cards are on their way back', () => {
  const vowels = (due: number, box = 2): State => ({
    ...updateSettings(defaultState(), { rows: ['basic:Vowels'] }),
    stats: Object.fromEntries(['あ', 'い', 'う', 'え', 'お'].map(kana => [kana, stat(box, due)])),
  });
  const screen = (state: State) => text(toMarkup(doneScreen(state, newSession(), NOW)));
  const soon = screen(vowels(NOW + 10 * MINUTE));
  assert.match(soon, /Take a break 5 cards you are learning are back in 10:00 \./);
  assert.match(soon, /Finish them now/);
  assert.doesNotMatch(soon, /Done for today/);
  const later = screen(vowels(NOW + LEARN_AHEAD + 20 * MINUTE, 3));
  assert.match(later, /Take a break/);
  assert.doesNotMatch(later, /Finish them now/, 'an hour’s gap is worth waiting for');
  assert.match(screen(vowels(NOW - 1)), /5 cards are ready .* Continue/);
  assert.match(screen(vowels(NOW + 3 * DAY, 5)), /Done for today/);
  assert.equal(learningBatch(vowels(NOW + 3 * DAY, 5), NOW), null);
});

test('a typed meaning may differ in its ending, be a synonym or have a typo', () => {
  assert.ok(typed('はじまる', 'begin') && typed('はじまる', 'to begin') && typed('はじまる', 'start'));
  assert.ok(typed('おおきい', 'large'));
  assert.ok(typed('がっこう', 'schol') && typed('がっこう', 'shcool'));
  assert.ok(typed('くるま', 'cars') && typed('くるま', 'automobile'));
  assert.ok(typed('いえ', 'home'));
  assert.ok(typed('せんせい', 'teachar'));
});

test('a different meaning stays wrong, however close', () => {
  assert.ok(!typed('いえ', 'horse'), 'another card’s meaning is no typo');
  assert.ok(!typed('いえ', 'mouse'), 'nor is a different first letter');
  assert.ok(!typed('ねこ', 'cap'), 'short words have to be exact');
  assert.ok(!typed('おおきい', 'small') && !typed('がっこう', '') && !typed('がっこう', '?'));
  const news = KANA.find(item => item.meanings?.includes('news'));
  assert.ok(news && !isCorrectAnswer(news, 'meaning', 'new'));
  const hard = KANA.find(item => item.kana === 'かたい' && item.meanings?.includes('hard'));
  const difficult = getKana('むずかしい');
  assert.ok(hard && isCorrectAnswer(difficult, 'meaning', 'hard') && !isCorrectAnswer(hard, 'meaning', 'difficult'));
});

test('editDistance counts letters added, left out, changed or swapped', () => {
  assert.equal(editDistance('school', 'school'), 0);
  assert.equal(editDistance('school', 'schol'), 1);
  assert.equal(editDistance('school', 'shcool'), 1);
  assert.equal(editDistance('たべる', 'のべる'), 1);
  assert.equal(editDistance('', 'abc'), 3);
});

test('kindOf tells verbs and adjectives from other words', () => {
  assert.equal(kindOf(getKana('たべる')), 'verb');
  assert.equal(kindOf(getKana('はじまる')), 'verb');
  assert.equal(kindOf(getKana('おおきい')), 'adjective');
  assert.equal(kindOf(getKana('ねこ')), 'other');
});

test('the wrong options for a word look and sound like it', () => {
  const eat = getKana('たべる');
  const others = KANA.filter(item => item.group === eat.group && item !== eat);
  const middle = () => 0.5;
  const average = (kana: string[]) =>
    kana.reduce((sum, other) => sum + editDistance(eat.kana, other), 0) / Math.max(1, kana.length);
  const closest = mostAlike(eat, others, 'sound', middle).slice(0, 3);
  assert.ok(average(closest.map(item => item.kana)) < average(others.map(item => item.kana)));
  assert.ok(closest.every(item => Math.abs(item.kana.length - eat.kana.length) <= 1));

  for (const id of ['たべる', 'おおきい', 'がっこう', 'はじまる', 'あたま']) {
    const item = getKana(id);
    for (const direction of ['read', 'recall', 'listen', 'meaning'] as const) {
      for (let i = 0; i < 5; i++) {
        const choices = buildChoices(item, { direction });
        assert.equal(new Set(choices).size, 4, `${id} ${direction}`);
        assert.equal(
          choices.filter(choice => isCorrectAnswer(item, direction, choice)).length,
          1,
          `${id} ${direction}`,
        );
        if (direction !== 'recall') continue;
        const wrong = choices.filter(choice => choice !== item.kana).map(findKana);
        assert.ok(wrong.every(other => !other?.meanings?.some(meaning => meansSame(item, meaning))));
      }
    }
  }
});

test('a verb’s meaning is picked from other verbs', () => {
  const meanings = buildChoices(getKana('たべる'), { direction: 'meaning', random: () => 0.5 });
  assert.ok(meanings.filter(meaning => meaning.startsWith('to ')).length >= 3, meanings.join(', '));
});

// Everything picked is known, so there is nothing new left in it.
function finished(settings: Partial<Settings>): State {
  const state = updateSettings(defaultState(), settings);
  const { rows, script } = state.settings;
  return KANA.filter(item => rows.includes(item.rowId) && (script === 'both' || item.script === script)).reduce(
    (known, item) => markKnown(known, item, NOW),
    state,
  );
}
const labels = (state: State) => suggestions(state).map(({ label }) => label);

test('finishing the basic hiragana suggests dakuten, katakana, first words and another direction', () => {
  const state = finished({});
  assert.deepEqual(labels(state), ['Dakuten', 'Katakana', 'Everyday words', 'Recall']);
  const screen = text(toMarkup(doneScreen(state, newSession(), NOW)));
  assert.match(screen, /What’s next .* Dakuten .* Katakana .* Everyday words .* Recall/);
  assert.doesNotMatch(text(toMarkup(doneScreen(defaultState(), newSession(), NOW))), /What’s next/);

  for (const { changes } of suggestions(state).slice(0, 3)) {
    const next = chooseNext(updateSettings(state, changes), newSession(), { now: NOW });
    assert.ok(next.status === 'card' && next.kind === 'new', 'each brings new cards');
  }
  const katakana = suggestions(state).find(({ id }) => id === 'katakana');
  assert.deepEqual(katakana?.changes, { script: 'both' });
});

test('suggestions follow what has been learned', () => {
  const recalled = finished({});
  const mixed = { ...recalled, stats: { ...recalled.stats, 'recall:あ': stat(5, NOW + DAY) } };
  assert.ok(labels(mixed).includes('Mixed practice'));
  assert.ok(!labels(updateSettings(mixed, { direction: 'mixed' })).includes('Mixed practice'));
  const some = finished({ rows: ['basic:Vowels'], script: 'both' });
  assert.equal(labels(some)[0], 'The rest of Basic');
  const katakana = suggestions(finished({ script: 'katakana' }));
  assert.ok(katakana.some(({ id }) => id === 'hiragana'));
  assert.match(katakana[0]?.detail ?? '', /^ガ/);

  const rows = [...new Set(KANA.filter(item => item.group === 'k5').map(item => item.rowId))];
  const kanji = suggestions(finished({ rows }));
  assert.ok(kanji.some(({ id }) => id === 'k4'));
  assert.ok(!kanji.some(({ id }) => id === 'dakuten'), 'someone past kana isn’t sent back to it');
  const words = suggestions(
    finished({
      rows: KANA.filter(isWord)
        .filter(w => w.group === 'words')
        .map(w => w.rowId),
    }),
    9,
  );
  const grammar = words.find(({ id }) => id === 'g5');
  assert.equal(grammar?.changes.direction, 'mixed', 'grammar can’t be read, so practice becomes mixed');
});

test('the sound after an answer is on unless it was turned off', () => {
  assert.equal(migrateState({ version: 12, settings: {} }).settings.autoplay, true);
  assert.equal(migrateState({ version: 13, settings: { autoplay: false } }).settings.autoplay, false);
  assert.equal(migrateState({ version: 13, settings: { autoplay: 'no' } }).settings.autoplay, true);
});
