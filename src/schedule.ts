import { DECK_GROUP } from './decks.ts';
import { afterLapse, afterRecall, firstMemory, GOOD, HARD, type Memory } from './fsrs.ts';
import { findKana, isWord, kanjiOfWord, parseStatKey, statKey } from './kana.ts';
import type { Direction, Entry, KanaItem, Level, Mode, Outcome, Pick, Stat } from './types.ts';
import { randomFrom, type Random } from './util.ts';

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const INTERVALS = [
  0,
  MINUTE,
  10 * MINUTE,
  HOUR,
  DAY,
  3 * DAY,
  7 * DAY,
  21 * DAY,
  60 * DAY,
  120 * DAY,
  240 * DAY,
];
export const MAX_BOX = INTERVALS.length - 1;
export const MASTERED_BOX = 5;
export const LEARNING_LIMIT = 5;
export const PEEK_PENALTY = 2;
export const MISS_PENALTY = 3;
// The furthest a card is left after a miss or a peek: the 1-hour step, one below a review.
export const LAPSE_BOX = 3;
export const MAX_TIMED_MS = 60 * 1000;
// The longest a review waits, however well a card is known.
export const MAX_INTERVAL = 365 * DAY;

export type Stats = Record<string, Stat>;

export const isSeen = (stats: Stats, key: string): boolean => (stats[key]?.box ?? 0) > 0;
export function isDue(stats: Stats, key: string, now: number): boolean {
  const stat = stats[key];
  return stat !== undefined && stat.box > 0 && stat.due <= now;
}

export const intervalFor = (box: number): number => INTERVALS[box] ?? 0;

// A card whose last gap was a day or more is a review. The shorter steps before it, and a card just missed, are still
// being learned: the daily review limit and catch-up leave them alone, or the day's learning would be lost.
export const REVIEW_BOX = 4;
export const isReview = (stat: Stat | undefined): boolean => (stat?.box ?? 0) >= REVIEW_BOX;
export const isDueReview = (stats: Stats, key: string, now: number): boolean =>
  isReview(stats[key]) && isDue(stats, key, now);

// The step a gap has reached, which is what mastery and readiness go by.
export function boxForInterval(interval: number): number {
  const box = INTERVALS.findLastIndex(step => step <= interval);
  return Math.max(box, REVIEW_BOX);
}

const inHundredths = (value: number): number => Math.round(value * 100) / 100;
const DIFFICULTY_PER_MISS = 14;

// A card's memory. A card past the learning steps with none saved has progress from before the app kept it: its gap so
// far is the best guess at its stability, and its share of misses at its difficulty.
export function memoryOf(stat: Omit<Stat, 'streak' | 'due' | 'last'>): Memory {
  if (stat.s && stat.d) return { stability: stat.s, difficulty: stat.d };
  const total = stat.correct + stat.wrong;
  const easiest = firstMemory(GOOD).difficulty;
  return {
    stability: Math.max(intervalFor(stat.box), DAY) / DAY,
    difficulty: inHundredths(Math.min(10, easiest + (total ? stat.wrong / total : 0) * DIFFICULTY_PER_MISS)),
  };
}

const withMemory = (stat: Stat, { stability, difficulty }: Memory): Stat => ({
  ...stat,
  s: inHundredths(stability),
  d: inHundredths(difficulty),
});

export function levelOf(stat: Stat | undefined): Level {
  if (!stat?.box) return 'new';
  if (stat.box >= MASTERED_BOX) return 'mastered';
  if (stat.box === 1) return 'weak';
  return 'learning';
}

export const PACE_SAMPLE_SIZE = 8;
// How much longer a word or a meaning may take than a single character.
const WORD_TIME = 1.5;

export function baseThreshold(item: KanaItem, mode: Mode, direction: Direction = 'read'): number {
  if (direction === 'write') return Infinity;
  const typed = direction === 'recall' || direction === 'listen' || direction === 'cloze' ? 8000 : 6000;
  const base = (mode === 'choose' ? 4000 : typed) + (direction === 'listen' ? 1000 : 0);
  // A gap in a sentence takes the whole sentence to read.
  if (direction === 'cloze') return base * 2;
  return isWord(item) || direction === 'meaning' ? base * WORD_TIME : base;
}

// The learner's usual time for a direction, as the time a single character would take. Words are timed apart from
// characters, as they take longer to read and type; `words` says which of the two is asked for.
export function personalPace(stats: Stats, direction: Direction, words = false): number | null {
  const times: number[] = [];
  for (const [key, { avgMs }] of Object.entries(stats)) {
    if (!avgMs) continue;
    const { direction: statDirection, kana } = parseStatKey(key);
    if (statDirection !== direction) continue;
    const item = findKana(kana);
    if (item && isWord(item) === words) times.push(avgMs);
  }
  times.sort((a, b) => a - b);
  if (times.length < PACE_SAMPLE_SIZE) return null;
  const median = times[Math.floor(times.length / 2)];
  return median === undefined ? null : median / (words ? WORD_TIME : 1);
}

export function slowThreshold(
  item: KanaItem,
  mode: Mode,
  direction: Direction = 'read',
  pace: number | null = null,
): number {
  const base = baseThreshold(item, mode, direction);
  if (pace === null) return base;
  const personal = pace * 2 * (isWord(item) || direction === 'meaning' ? WORD_TIME : 1);
  return Math.min(base * 2, Math.max(base * 0.6, personal));
}

interface OutcomeInput {
  isCorrect: boolean;
  revealed: boolean;
  ms: number | null;
  threshold: number;
}

export function outcomeFor({ isCorrect, revealed, ms, threshold }: OutcomeInput): Outcome {
  if (revealed) return 'peeked';
  if (!isCorrect) return 'wrong';
  return ms !== null && ms > threshold ? 'slow' : 'correct';
}

// Gaps of a day or more vary by up to this much, so cards learned together don't keep coming due together.
export const INTERVAL_FUZZ = 0.1;

const fuzzed = (interval: number, random: Random): number =>
  interval < DAY ? interval : Math.round(interval * (1 + INTERVAL_FUZZ * (2 * random() - 1)));

export const fuzzedInterval = (box: number, random: Random = Math.random): number => fuzzed(intervalFor(box), random);

// Schedules a card from its memory. Stability is the time until the chance of remembering falls to 90%, the retention
// aimed for, so it is also the gap.
function scheduleByMemory(stat: Stat, now: number, random: Random): Stat {
  const interval = Math.min(Math.max((stat.s ?? 0) * DAY, DAY), MAX_INTERVAL);
  return { ...stat, box: boxForInterval(interval), due: now + fuzzed(interval, random) };
}

// How much of a typed answer's growth a gap gets when the answer was picked from options. A pick can be a lucky guess,
// or the other options ruled out, so it shows less. With this share, simulated learners who guess right four times in
// ten when they have forgotten still remember 90% of the cards that come up, as they do when typing.
export const PICKED_GROWTH = 0.7;

function rememberedMemory(stat: Stat, elapsedDays: number, outcome: 'correct' | 'slow', picked: boolean): Memory {
  const before = memoryOf(stat);
  const after = afterRecall(before, elapsedDays, outcome === 'correct' ? GOOD : HARD);
  if (!picked) return after;
  return { ...after, stability: before.stability + (after.stability - before.stability) * PICKED_GROWTH };
}

export function applyAnswer(
  previous: Stat | undefined,
  outcome: Outcome,
  now: number,
  ms: number | null = null,
  random: Random = Math.random,
  picked = false,
): Stat {
  const stat: Stat = { correct: 0, wrong: 0, streak: 0, box: 0, due: now, ...previous, last: now };
  delete stat.moved;
  const scheduled = stat.box <= 1 || stat.due <= now;
  const elapsedDays = previous ? (now - previous.last) / DAY : 0;
  const reviewed = stat.box >= REVIEW_BOX;

  if (outcome === 'correct' || outcome === 'slow') {
    stat.correct++;
    stat.streak++;
    if (ms !== null) stat.avgMs = Math.round(stat.avgMs ? stat.avgMs * 0.7 + ms * 0.3 : ms);
    if (!scheduled) return stat;
    if (reviewed) {
      return scheduleByMemory(withMemory(stat, rememberedMemory(stat, elapsedDays, outcome, picked)), now, random);
    }
    // A card still being learned moves on however long it took: being slow at first is part of learning, and new cards
    // wait while too many are on the first step.
    if (stat.box < REVIEW_BOX - 1) {
      stat.box = stat.box ? stat.box + 1 : 2;
      stat.due = now + intervalFor(stat.box);
      return stat;
    }
    // Past the learning steps. A card that has lapsed goes back to the gap its memory still supports; one meeting its
    // first review gets a day, and its memory starts from how the learning steps went.
    if (stat.s) return scheduleByMemory(stat, now, random);
    return {
      ...withMemory(stat, firstMemory(stat.wrong ? HARD : GOOD)),
      box: REVIEW_BOX,
      due: now + fuzzedInterval(REVIEW_BOX, random),
    };
  }

  // A miss or a peek moves the card back a few steps rather than to the start, so a long-known card isn't relearned from
  // scratch, but never leaves it past the 1-hour step: one right answer a minute later doesn't show it has been
  // remembered. Its memory drops only for a review, as the steps after a lapse are still part of the same lapse. Either
  // way it comes back a minute later to be answered.
  const lapsed = reviewed ? withMemory(stat, afterLapse(memoryOf(stat), elapsedDays)) : stat;
  lapsed.streak = 0;
  if (outcome === 'wrong') lapsed.wrong++;
  const penalty = outcome === 'wrong' ? MISS_PENALTY : PEEK_PENALTY;
  lapsed.box = Math.max(1, Math.min(lapsed.box - penalty, LAPSE_BOX));
  lapsed.due = now + intervalFor(1);
  return lapsed;
}

// A card that keeps being missed isn't helped by more of the same reviews: it needs a closer look, or a rest.
export const LEECH_MISSES = 8;
export const isLeech = (stat: Stat | undefined): boolean =>
  stat !== undefined &&
  stat.wrong >= LEECH_MISSES &&
  stat.box < MASTERED_BOX &&
  stat.wrong * 3 >= stat.correct + stat.wrong;

function weightOf(stats: Stats, key: string): number {
  const stat = stats[key];
  if (!stat) return 3;
  const total = stat.correct + stat.wrong;
  const missRate = total ? stat.wrong / total : 1;
  return 0.4 + missRate * 4 + Math.max(0, 3 - stat.streak) * 0.6;
}

interface WeightedPickOptions {
  direction?: Direction;
  random?: Random;
}

export function weightedPick(
  items: KanaItem[],
  stats: Stats,
  currentItem: KanaItem | null,
  { direction = 'read', random = Math.random }: WeightedPickOptions = {},
): KanaItem | undefined {
  const candidates = currentItem && items.length >= 4 ? items.filter(item => item !== currentItem) : items;
  const weighted = candidates.map(item => ({ item, weight: weightOf(stats, statKey(item, direction)) }));
  let roll = random() * weighted.reduce((sum, entry) => sum + entry.weight, 0);
  for (const { item, weight } of weighted) {
    roll -= weight;
    if (roll <= 0) return item;
  }
  return candidates.at(-1);
}

interface PickNextOptions {
  pool: KanaItem[];
  stats: Stats;
  direction?: Direction;
  currentItem?: KanaItem | null;
  now?: number;
  allowNew?: boolean;
  random?: Random;
}

// New words come first once every kanji they are written with is past its first step in Read.
export function knowsKanjiOf(word: KanaItem, stats: Stats): boolean {
  const kanji = kanjiOfWord(word);
  return kanji.length > 0 && kanji.every(item => (stats[statKey(item, 'read')]?.box ?? 0) >= 2);
}

// A conjugation card comes first once the word it conjugates is past its first step, read or understood.
export function knowsBaseWord(item: KanaItem, stats: Stats): boolean {
  const base = item.cloze?.baseId;
  return base !== undefined && Math.max(stats[base]?.box ?? 0, stats[`meaning:${base}`]?.box ?? 0) >= 2;
}

export function pickNext({ pool, direction = 'read', ...options }: PickNextOptions): Pick | null {
  const pick = pickEntry({ ...options, entries: pool.map(item => ({ item, direction })) });
  return pick && { item: pick.item, kind: pick.kind };
}

// An entry with the key its progress is saved under, and the keys of the other directions its item is practised in.
export interface KeyedEntry {
  entry: Entry;
  key: string;
  siblings: readonly string[];
}

// Someone with every set on has tens of thousands of entries, and each answer goes over all of them more than once, so
// their keys are only made once for a list.
const keyed = new WeakMap<readonly Entry[], readonly KeyedEntry[]>();
export function keyedEntries(entries: readonly Entry[]): readonly KeyedEntry[] {
  const known = keyed.get(entries);
  if (known) return known;
  const byItem = new Map<KanaItem, Entry[]>();
  for (const entry of entries) {
    const siblings = byItem.get(entry.item);
    if (siblings) siblings.push(entry);
    else byItem.set(entry.item, [entry]);
  }
  const list = entries.map(entry => ({
    entry,
    key: statKey(entry.item, entry.direction),
    siblings: (byItem.get(entry.item) ?? [])
      .filter(other => other.direction !== entry.direction)
      .map(other => statKey(other.item, other.direction)),
  }));
  keyed.set(entries, list);
  return list;
}

interface PickEntryOptions extends Omit<PickNextOptions, 'pool' | 'direction'> {
  // Not to be changed afterwards, as the keys made for it are kept.
  entries: readonly Entry[];
  // Which unseen entries may be introduced now; mixed practice holds other directions back until a card can be read.
  canIntroduce?: (entry: Entry) => boolean;
  // Whether reviews may still be shown today; once the daily limit is reached, due reviews wait for tomorrow.
  reviewsLeft?: boolean;
  // New entries asked for by name, which keep their place at the front: words saved from the Read tab. An imported
  // deck's words always do.
  chosen?: (entry: Entry) => boolean;
}

// A word met in one direction gives away the answer in another (水 read as mizu, then 水 for its meaning), so while one
// direction of it has been answered recently, the others wait. Cards still being learned can't wait that long, as their
// steps are short, but they stay a few minutes apart when anything else is due.
export const SIBLING_GAP = 12 * HOUR;
export const SIBLING_APART = 5 * MINUTE;

// How long ago another direction of an entry's item was answered. Only directions being practised count: someone who
// practises one direction on its own has chosen to.
function sinceSibling({ siblings }: KeyedEntry, stats: Stats, now: number): number {
  let latest = -Infinity;
  for (const key of siblings) {
    const last = stats[key]?.last;
    if (last !== undefined && last > latest) latest = last;
  }
  return now - latest;
}

// Whether an entry waits for another direction of its item, as reviews and directions not started yet do.
export function heldBySibling(card: KeyedEntry, stats: Stats, now: number): boolean {
  const stat = stats[card.key];
  return (!stat?.box || isReview(stat)) && sinceSibling(card, stats, now) < SIBLING_GAP;
}

// The first `count` cards to come due, in order. Sorting them all to find a few takes far longer.
function soonest(cards: readonly KeyedEntry[], stats: Stats, count: number): KeyedEntry[] {
  const dueAt = (card: KeyedEntry | undefined) => (card && stats[card.key]?.due) ?? 0;
  const first: KeyedEntry[] = [];
  for (const card of cards) {
    let place = first.length;
    while (place > 0 && dueAt(first[place - 1]) > dueAt(card)) place--;
    if (place === count) continue;
    first.splice(place, 0, card);
    if (first.length > count) first.pop();
  }
  return first;
}

// Reviews that are due come first, then new cards (up to the daily limit, and not while too many are struggling),
// then the reviews due soonest.
export function pickEntry({
  entries,
  stats,
  currentItem = null,
  now = Date.now(),
  allowNew = true,
  canIntroduce = () => true,
  reviewsLeft = true,
  random = Math.random,
  chosen = () => false,
}: PickEntryOptions): (Pick & Entry) | null {
  const cards = keyedEntries(entries);
  // Reviews held back by the daily limit aren't shown at all today, not even as extra practice.
  const shown = reviewsLeft ? cards : cards.filter(({ key }) => !isDueReview(stats, key, now));
  if (!shown.length) return null;
  const apartFromCurrent = currentItem ? shown.filter(({ entry }) => entry.item !== currentItem) : shown;
  const others = apartFromCurrent.length ? apartFromCurrent : shown;
  const held = (card: KeyedEntry) => heldBySibling(card, stats, now);

  const due = others.filter(card => isDue(stats, card.key, now) && !held(card));
  const apart = due.filter(card => sinceSibling(card, stats, now) >= SIBLING_APART);
  const review = randomFrom(soonest(apart.length ? apart : due, stats, 3), random);
  if (review) return { ...review.entry, kind: 'review' };

  const struggling = cards.filter(({ key }) => stats[key]?.box === 1).length;
  const unseenEntries = others
    .filter(card => !isSeen(stats, card.key) && canIntroduce(card.entry) && !held(card))
    .map(({ entry }) => entry);
  // Words whose kanji are known go first, but never ahead of an imported deck's words or saved ones, which come first
  // anyway.
  const first = unseenEntries[0];
  const inDeck = (entry: Entry) => entry.item.group === DECK_GROUP || chosen(entry);
  const unseen =
    unseenEntries.find(
      entry =>
        inDeck(entry) === (first && inDeck(first)) &&
        (knowsKanjiOf(entry.item, stats) || knowsBaseWord(entry.item, stats)),
    ) ?? first;
  if (unseen && allowNew && struggling < LEARNING_LIMIT) return { ...unseen, kind: 'new' };

  // Extra practice leaves out what is waiting too, unless nothing else is left.
  const seen = others.filter(({ key }) => isSeen(stats, key));
  const free = seen.filter(card => !held(card));
  const ahead = randomFrom(soonest(free.length ? free : seen, stats, 4), random);
  if (ahead) return { ...ahead.entry, kind: 'ahead' };

  // With reviews held back for today there is nothing else to show; new cards keep to their own limit.
  if (shown.length < cards.length) return null;
  const fallback = unseen ?? others[0]?.entry;
  return fallback ? { ...fallback, kind: 'new' } : null;
}

export const CATCH_UP_DAYS = 5;

// How many of `count` reviews catch-up leaves for each day, and over how many days that spreads them.
export function catchUpPlan(count: number, perDay = 0, days = CATCH_UP_DAYS): { daily: number; days: number } {
  const share = Math.ceil(count / days);
  const daily = perDay > 0 ? Math.min(perDay, share) : share;
  return { daily, days: daily ? Math.ceil(count / daily) : 0 };
}

// Catch-up after a break: the reviews due now are shared out over the next few days instead of all at once. The
// weakest cards, and of those the longest overdue, stay due today; the rest move to the start of a later day. With
// `perDay` (the daily review limit) no day gets more than that, which can take more days.
export function spreadReviews(
  stats: Stats,
  keys: string[],
  now: number,
  { days = CATCH_UP_DAYS, perDay = 0 }: { days?: number; perDay?: number } = {},
): Stats {
  const due = keys
    .filter(key => isDueReview(stats, key, now))
    .sort((a, b) => {
      const x = stats[a];
      const y = stats[b];
      return x && y ? x.box - y.box || x.due - y.due : 0;
    });
  const { daily } = catchUpPlan(due.length, perDay, days);
  if (!daily || due.length <= daily) return stats;
  const startOfDayAfter = (offset: number): number => {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    return date.setDate(date.getDate() + offset);
  };
  const moved = { ...stats };
  due.forEach((key, i) => {
    const day = Math.floor(i / daily);
    const stat = stats[key];
    if (day && stat) moved[key] = { ...stat, due: startOfDayAfter(day), moved: now };
  });
  return moved;
}

// Cards on the short learning steps come back within the hour. Those due close together are waited for as one batch.
const BATCH_SPAN = 15 * MINUTE;
// A batch no further off than this may be finished straight away instead of waited for.
export const LEARN_AHEAD = 15 * MINUTE;

export interface LearningBatch {
  keys: string[];
  // When the last of them is back.
  readyAt: number;
}

// The cards still being learned that come back next, within the next hour or so, or null if none do.
export function nextLearningBatch(stats: Stats, keys: string[], now: number): LearningBatch | null {
  const waiting = keys
    .map(key => ({ key, stat: stats[key] }))
    .filter(({ stat }) => stat !== undefined && stat.box > 0 && !isReview(stat) && stat.due > now)
    .map(({ key, stat }) => ({ key, due: stat?.due ?? 0 }))
    .sort((a, b) => a.due - b.due);
  const [soonest] = waiting;
  if (!soonest || soonest.due - now > HOUR) return null;
  const batch = waiting.filter(({ due }) => due - soonest.due <= BATCH_SPAN);
  return { keys: batch.map(({ key }) => key), readyAt: batch.at(-1)?.due ?? soonest.due };
}

// Makes these cards due now, so answering them counts.
export function bringForward(stats: Stats, keys: string[], now: number): Stats {
  const moved = { ...stats };
  for (const key of keys) {
    const stat = stats[key];
    if (stat && stat.due > now) moved[key] = { ...stat, due: now, moved: now };
  }
  return moved;
}
