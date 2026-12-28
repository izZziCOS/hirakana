import { GROUPS } from './data.ts';
import {
  deckItems,
  deckOfItem,
  deckRowId,
  isDeckId,
  isDeckItemId,
  isDeckRowId,
  MAX_DECKS,
  sanitizeDecks,
} from './decks.ts';
import { addDays, DAY_HISTORY, dateOf, dayKey, type Days, logDay } from './days.ts';
import {
  DIRECTIONS,
  findKana,
  inScript,
  isGrammarGroup,
  KANA,
  parseStatKey,
  ROW_INFO,
  statKey,
  supportsDirection,
} from './kana.ts';
import {
  applyAnswer,
  DAY,
  fuzzedInterval,
  intervalFor,
  isDue,
  isReview,
  levelOf,
  MAX_BOX,
  memoryOf,
} from './schedule.ts';
import type {
  DayLog,
  Deck,
  DeckWord,
  Direction,
  GroupId,
  KanaItem,
  Mistake,
  MockResult,
  Mode,
  Outcome,
  PracticeDirection,
  ScriptSetting,
  Settings,
  SpeedCheck,
  Stat,
  State,
  Theme,
  Suspension,
} from './types.ts';
import { isObject, nonNegative, type Random, unique } from './util.ts';

export const STATE_VERSION = 13;
export const MAX_MOCK_TESTS = 50;
export const EXPORT_APP = 'kana-dojo';
export const MAX_MISTAKES = 2000;
export const DEFAULT_NEW_PER_DAY = 15;
export const NEW_PER_DAY_OPTIONS = [5, 10, 15, 25, 50];
// 0: no limit.
export const REVIEWS_PER_DAY_OPTIONS = [0, 50, 100, 200, 400];
export const GOAL_OPTIONS = [0, 10, 25, 50, 100];
const SCRIPT_SETTINGS: ScriptSetting[] = ['hiragana', 'katakana', 'both'];
const MODES: Mode[] = ['type', 'choose'];
const THEMES: Theme[] = ['system', 'light', 'dark'];
const SPEED_CHECKS: SpeedCheck[] = ['adaptive', 'off'];

type RawData = Record<string, unknown>;

const includes = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (list as readonly string[]).includes(value);

const defaultRows = (): string[] => ROW_INFO.filter(row => row.group === 'basic').map(row => row.id);

export const defaultState = (): State => ({
  version: STATE_VERSION,
  settings: {
    script: 'hiragana',
    rows: defaultRows(),
    mode: 'type',
    direction: 'read',
    newPerDay: DEFAULT_NEW_PER_DAY,
    reviewsPerDay: 0,
    goal: 0,
    speedCheck: 'adaptive',
    theme: 'system',
    kanaPad: false,
    introduce: true,
    autoplay: true,
  },
  stats: {},
  mistakes: [],
  days: {},
  bestStreak: 0,
  lastBackup: 0,
  deviceDays: {},
  settingsChangedAt: 0,
  resetAt: 0,
  mistakesClearedAt: 0,
  decks: [],
  deletedDecks: {},
  suspensions: {},
  mockTests: [],
  passages: {},
  saved: {},
});

const entriesOf = (value: unknown): [string, unknown][] => (isObject(value) ? Object.entries(value) : []);

const MIGRATIONS: Record<number, (data: RawData, now: number) => RawData> = {
  1: (data, now) => {
    const settings: RawData = isObject(data.settings) ? { ...data.settings } : {};
    if (Array.isArray(settings.groups) && !settings.rows) {
      const groups = settings.groups;
      settings.rows = ROW_INFO.filter(row => groups.includes(row.group)).map(row => row.id);
    }
    delete settings.groups;
    const stats = Object.fromEntries(
      entriesOf(data.stats).map(([kana, stat]) => {
        const streak = nonNegative(isObject(stat) ? stat.streak : 0);
        return [kana, { ...(isObject(stat) ? stat : {}), box: streak >= 3 ? 3 : streak > 0 ? 2 : 1, due: now }];
      }),
    );
    return { ...data, version: 2, settings, stats };
  },
  2: data => {
    const days: Record<string, { answers: number; learned: number }> = {};
    entriesOf(data.stats).forEach(([, stat]) => {
      const last = nonNegative(isObject(stat) ? stat.last : 0);
      if (!last) return;
      const key = dayKey(last);
      days[key] = { answers: (days[key]?.answers ?? 0) + 1, learned: 0 };
    });
    return { ...data, version: 3, days };
  },
  3: data => ({ ...data, version: 4 }),
  4: data => ({ ...data, version: 5 }),
  5: data => ({ ...data, version: 6 }),
  // Imported decks; the sanitising below fills them in.
  6: data => ({ ...data, version: 7 }),
  // The daily review limit, and reviews counted in the day log; the sanitising below fills them in.
  7: data => ({ ...data, version: 8 }),
  // Suspended cards; the sanitising below fills them in.
  8: data => ({ ...data, version: 9 }),
  // Mock test results and passages read; the sanitising below fills them in.
  9: data => ({ ...data, version: 10 }),
  // Each card's memory for scheduling; the sanitising below works it out for cards past the learning steps.
  10: data => ({ ...data, version: 11 }),
  // Words saved from the Read tab; the sanitising below fills them in.
  11: data => ({ ...data, version: 12 }),
  // Readings are no longer shown until a card is mastered, so cards have no kanji-only stage; the sanitising below drops
  // it. A card keeps its step and memory. Also the setting to say a card once it is answered.
  12: data => ({ ...data, version: 13 }),
};

function sanitizeStat(stat: RawData): Stat {
  const clean: Stat = {
    correct: nonNegative(stat.correct),
    wrong: nonNegative(stat.wrong),
    streak: nonNegative(stat.streak),
    box: Math.min(Math.floor(nonNegative(stat.box)), MAX_BOX),
    due: nonNegative(stat.due),
    last: nonNegative(stat.last),
  };
  const avgMs = nonNegative(stat.avgMs);
  if (avgMs) clean.avgMs = Math.round(avgMs);
  const moved = nonNegative(stat.moved);
  if (moved) clean.moved = moved;
  const stability = nonNegative(stat.s);
  const difficulty = nonNegative(stat.d);
  if (stability && difficulty) {
    clean.s = stability;
    clean.d = Math.min(10, Math.max(1, difficulty));
  } else if (isReview(clean)) {
    const memory = memoryOf(clean);
    clean.s = memory.stability;
    clean.d = memory.difficulty;
  }
  return clean;
}

type FindItem = (id: string) => KanaItem | undefined;

const validStatEntry =
  (find: FindItem) =>
  ([key, stat]: [string, unknown]): boolean => {
    const { direction, kana } = parseStatKey(key);
    const item = find(kana);
    return (
      item !== undefined && includes(DIRECTIONS, direction) && supportsDirection(item, direction) && isObject(stat)
    );
  };

// Kanji and word rows are named by position ("k5:N5 · 61–79"), so a longer list renames the last rows of a level. A
// saved row that no longer exists becomes the row of the same set that now holds its first card.
const NUMBERED_ROW = /^(.+ · )(\d+)(?:–(\d+))?$/;

function currentRow(id: string): string | undefined {
  const [, name, first] = NUMBERED_ROW.exec(id) ?? [];
  if (!name || !first) return undefined;
  const start = Number(first);
  return ROW_INFO.find(row => {
    const [, rowName, rowFirst, rowLast = rowFirst] = NUMBERED_ROW.exec(row.id) ?? [];
    return rowName === name && Number(rowFirst) <= start && start <= Number(rowLast);
  })?.id;
}

function sanitizeSettings(raw: unknown, decks: Deck[]): Settings {
  const fresh = defaultState().settings;
  const settings = isObject(raw) ? raw : {};
  const knownRows = new Set([
    ...ROW_INFO.filter(row => !isDeckRowId(row.id)).map(row => row.id),
    ...decks.map(deckRowId),
  ]);
  const rows = unique(
    (Array.isArray(settings.rows) ? settings.rows : []).flatMap(id => {
      if (typeof id !== 'string') return [];
      const row = knownRows.has(id) ? id : currentRow(id);
      return row ? [row] : [];
    }),
  );
  return {
    script: includes(SCRIPT_SETTINGS, settings.script) ? settings.script : fresh.script,
    rows: rows.length ? rows : fresh.rows,
    mode: includes(MODES, settings.mode) ? settings.mode : fresh.mode,
    direction: includes([...DIRECTIONS, 'mixed'], settings.direction) ? settings.direction : fresh.direction,
    newPerDay:
      typeof settings.newPerDay === 'number' && NEW_PER_DAY_OPTIONS.includes(settings.newPerDay)
        ? settings.newPerDay
        : fresh.newPerDay,
    reviewsPerDay:
      typeof settings.reviewsPerDay === 'number' && REVIEWS_PER_DAY_OPTIONS.includes(settings.reviewsPerDay)
        ? settings.reviewsPerDay
        : fresh.reviewsPerDay,
    goal: typeof settings.goal === 'number' && GOAL_OPTIONS.includes(settings.goal) ? settings.goal : fresh.goal,
    speedCheck: includes(SPEED_CHECKS, settings.speedCheck) ? settings.speedCheck : fresh.speedCheck,
    theme: includes(THEMES, settings.theme) ? settings.theme : fresh.theme,
    kanaPad: typeof settings.kanaPad === 'boolean' ? settings.kanaPad : fresh.kanaPad,
    introduce: typeof settings.introduce === 'boolean' ? settings.introduce : fresh.introduce,
    autoplay: typeof settings.autoplay === 'boolean' ? settings.autoplay : fresh.autoplay,
  };
}

function sanitizeMistakes(raw: unknown, find: FindItem): Mistake[] {
  return (Array.isArray(raw) ? raw : [])
    .filter((m): m is RawData => isObject(m) && typeof m.kana === 'string' && Boolean(find(m.kana)))
    .filter(m => typeof m.at === 'number' && Number.isFinite(m.at))
    .map(m => ({
      kana: m.kana as string,
      given: typeof m.given === 'string' ? m.given : '',
      at: m.at as number,
      direction: includes(DIRECTIONS, m.direction) ? m.direction : 'read',
    }))
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_MISTAKES);
}

export const MAX_DEVICES = 20;

function sanitizeDays(raw: unknown): Record<string, DayLog> {
  return Object.fromEntries(
    entriesOf(raw)
      .filter((entry): entry is [string, RawData] => /^\d{4}-\d{2}-\d{2}$/.test(entry[0]) && isObject(entry[1]))
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-DAY_HISTORY)
      .map(([key, day]) => [
        key,
        {
          answers: nonNegative(day.answers),
          learned: nonNegative(day.learned),
          reviews: nonNegative(day.reviews),
          scored: nonNegative(day.scored),
          correct: nonNegative(day.correct),
        },
      ]),
  );
}

export const MAX_DELETED_DECKS = 200;

// Per-item choices that sync, such as suspensions: whether it is on, and when that was chosen.
const toggles = (raw: unknown, keep: (id: string) => boolean): Record<string, Suspension> =>
  Object.fromEntries(
    entriesOf(raw)
      .filter((entry): entry is [string, RawData] => keep(entry[0]) && isObject(entry[1]))
      .map(([id, toggle]) => [id, { on: toggle.on === true, at: nonNegative(toggle.at) }]),
  );

function sanitizeState(data: RawData): State {
  const decks = sanitizeDecks(data.decks);
  // Cards of imported decks are checked against the decks saved with them, not the ones this tab has open.
  const deckCards = new Map(decks.flatMap(deckItems).map(item => [item.id, item]));
  const find: FindItem = id => (isDeckItemId(id) ? deckCards.get(id) : findKana(id));
  return {
    version: STATE_VERSION,
    settings: sanitizeSettings(data.settings, decks),
    stats: Object.fromEntries(
      entriesOf(data.stats)
        .filter(validStatEntry(find))
        .map(([key, stat]) => [key, sanitizeStat(stat as RawData)]),
    ),
    mistakes: sanitizeMistakes(data.mistakes, find),
    days: sanitizeDays(data.days),
    bestStreak: nonNegative(data.bestStreak),
    lastBackup: nonNegative(data.lastBackup),
    deviceDays: Object.fromEntries(
      entriesOf(data.deviceDays)
        .slice(0, MAX_DEVICES)
        .map(([device, days]) => [device, sanitizeDays(days)]),
    ),
    settingsChangedAt: nonNegative(data.settingsChangedAt),
    resetAt: nonNegative(data.resetAt),
    mistakesClearedAt: nonNegative(data.mistakesClearedAt),
    decks,
    deletedDecks: Object.fromEntries(
      entriesOf(data.deletedDecks)
        .filter((entry): entry is [string, number] => isDeckId(entry[0]) && typeof entry[1] === 'number')
        .filter(([id]) => !decks.some(deck => deck.id === id))
        .sort(([, a], [, b]) => b - a)
        .slice(0, MAX_DELETED_DECKS)
        .map(([id, at]) => [id, nonNegative(at)]),
    ),
    suspensions: toggles(data.suspensions, id => find(id) !== undefined),
    // Only the app's own words and kanji are saved from the Read tab.
    saved: toggles(data.saved, id => !isDeckItemId(id) && findKana(id) !== undefined),
    mockTests: (Array.isArray(data.mockTests) ? data.mockTests : [])
      .filter((result): result is RawData => isObject(result) && [1, 2, 3, 4, 5].includes(result.level as number))
      .map(result => ({
        level: result.level as number,
        correct: nonNegative(result.correct),
        total: nonNegative(result.total),
        at: nonNegative(result.at),
      }))
      .sort((a, b) => b.at - a.at)
      .slice(0, MAX_MOCK_TESTS),
    // Passages load on demand, so their ids are only checked for their form.
    passages: Object.fromEntries(
      entriesOf(data.passages)
        .filter((entry): entry is [string, RawData] => /^[a-z0-9-]+$/.test(entry[0]) && isObject(entry[1]))
        .map(([id, result]) => [
          id,
          { correct: nonNegative(result.correct), total: nonNegative(result.total), at: nonNegative(result.at) },
        ]),
    ),
  };
}

export function migrateState(raw: unknown, now = Date.now()): State {
  if (!isObject(raw)) return defaultState();
  let data: RawData = structuredClone(raw);
  let version =
    typeof data.version === 'number' && Number.isInteger(data.version) && data.version > 0 ? data.version : 1;
  while (version < STATE_VERSION) {
    const migrate = MIGRATIONS[version];
    if (!migrate) throw new Error(`No migration from version ${version}`);
    data = migrate(data, now);
    version++;
  }
  return sanitizeState(data);
}

// `device` lets an import on another device merge this device's day log without counting it twice.
export const exportPayload = (state: State, now = Date.now(), device?: string) => ({
  app: EXPORT_APP,
  exportedAt: new Date(now).toISOString(),
  ...(device ? { device } : {}),
  data: state,
});

export interface ImportedProgress {
  state: State;
  device: string | null;
}

export function parseImport(text: string, now = Date.now()): ImportedProgress {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('That file isn’t valid JSON.');
  }
  if (!isObject(payload) || payload.app !== EXPORT_APP || !isObject(payload.data)) {
    throw new Error('That file isn’t a Kana Dojo progress export.');
  }
  if (typeof payload.data.version === 'number' && payload.data.version > STATE_VERSION) {
    throw new Error('That file comes from a newer version of Kana Dojo.');
  }
  return {
    state: migrateState(payload.data, now),
    device: typeof payload.device === 'string' && payload.device ? payload.device : null,
  };
}

export interface AnswerEvent {
  item: KanaItem;
  direction: Direction;
  outcome: Outcome;
  given: string | null;
  ms: number | null;
  now: number;
  run: number;
  // Whether it was picked from options rather than typed.
  picked?: boolean;
}

export function recordAnswer(
  state: State,
  { item, direction, outcome, given, ms, now, run, picked = false }: AnswerEvent,
): State {
  const key = statKey(item, direction);
  const previous = state.stats[key];
  const right = outcome === 'correct' || outcome === 'slow';
  return {
    ...state,
    stats: { ...state.stats, [key]: applyAnswer(previous, outcome, now, ms, Math.random, picked) },
    days: logDay(state.days, now, {
      answers: 1,
      learned: previous?.box ? 0 : 1,
      // A review answered early, as extra practice, isn't one of the day's reviews.
      reviews: isReview(previous) && (previous?.due ?? now) <= now ? 1 : 0,
      scored: outcome === 'peeked' ? 0 : 1,
      correct: right ? 1 : 0,
    }),
    mistakes:
      outcome === 'wrong'
        ? [{ kana: item.id, given: given ?? '', at: now, direction }, ...state.mistakes].slice(0, MAX_MISTAKES)
        : state.mistakes,
    bestStreak: Math.max(state.bestStreak, run),
  };
}

export const recordMockTest = (state: State, result: MockResult): State => ({
  ...state,
  mockTests: [result, ...state.mockTests].slice(0, MAX_MOCK_TESTS),
});

export const recordPassage = (state: State, id: string, correct: number, total: number, now = Date.now()): State => ({
  ...state,
  passages: { ...state.passages, [id]: { correct, total, at: now } },
});

export const isSuspended = (state: Pick<State, 'suspensions'>, id: string): boolean =>
  state.suspensions[id]?.on === true;

export const isSaved = (state: State, id: string): boolean => state.saved[id]?.on === true;

export const setSaved = (state: State, id: string, on: boolean, now = Date.now()): State => ({
  ...state,
  saved: { ...state.saved, [id]: { on, at: now } },
});

// The words and kanji saved from the Read tab, the latest first.
export const savedItems = (state: Pick<State, 'saved'>): KanaItem[] =>
  Object.entries(state.saved)
    .filter(([, entry]) => entry.on)
    .sort(([, a], [, b]) => b.at - a.at)
    .map(([id]) => findKana(id))
    .filter((item): item is KanaItem => item !== undefined);

export const setSuspended = (state: State, id: string, on: boolean, now = Date.now()): State => ({
  ...state,
  suspensions: { ...state.suspensions, [id]: { on, at: now } },
});

// "I know this" leaves a card at the 3-week step, or wherever further along it already is.
export const KNOWN_BOX = 7;

// The directions "I know this" applies to: the one a card starts in, the one being practised and any already practised.
// Others stay as they are, since a direction with progress is one mixed practice takes up.
function knownDirections(state: State, item: KanaItem): Direction[] {
  return DIRECTIONS.filter(
    direction =>
      supportsDirection(item, direction) &&
      (direction === 'read' ||
        direction === 'cloze' ||
        direction === state.settings.direction ||
        state.stats[statKey(item, direction)] !== undefined),
  );
}

export const isKnown = (state: State, item: KanaItem): boolean =>
  knownDirections(state, item).every(direction => (state.stats[statKey(item, direction)]?.box ?? 0) >= KNOWN_BOX);

export function markKnown(state: State, item: KanaItem, now = Date.now(), random: Random = Math.random): State {
  const stats = { ...state.stats };
  for (const direction of knownDirections(state, item)) {
    const key = statKey(item, direction);
    const previous = stats[key];
    if ((previous?.box ?? 0) >= KNOWN_BOX) continue;
    stats[key] = {
      correct: previous?.correct ?? 0,
      wrong: previous?.wrong ?? 0,
      streak: previous?.streak ?? 0,
      ...(previous?.avgMs ? { avgMs: previous.avgMs } : {}),
      box: KNOWN_BOX,
      due: now + fuzzedInterval(KNOWN_BOX, random),
      last: now,
      s: intervalFor(KNOWN_BOX) / DAY,
      d: memoryOf({ correct: 0, wrong: 0, ...previous, box: KNOWN_BOX }).difficulty,
    };
  }
  return { ...state, stats };
}

export const updateSettings = (state: State, changes: Partial<Settings>, now = Date.now()): State => ({
  ...state,
  settings: { ...state.settings, ...changes },
  settingsChangedAt: now,
});

function withRows(state: State, selected: Set<string>): State {
  if (!selected.size) return state;
  return updateSettings(state, { rows: ROW_INFO.map(row => row.id).filter(id => selected.has(id)) });
}

export function toggleRow(state: State, rowId: string): State {
  const selected = new Set(state.settings.rows);
  if (selected.has(rowId)) selected.delete(rowId);
  else selected.add(rowId);
  return withRows(state, selected);
}

export function toggleGroup(state: State, groupId: GroupId): State {
  const ids = ROW_INFO.filter(row => row.group === groupId).map(row => row.id);
  const selected = new Set(state.settings.rows);
  const allSelected = ids.every(id => selected.has(id));
  ids.forEach(id => (allSelected ? selected.delete(id) : selected.add(id)));
  return withRows(state, selected);
}

export interface GroupProgress {
  mastered: number;
  // Seen but not mastered yet.
  learning: number;
  total: number;
}

// The direction a set is shown in: the one practised, or when practice is mixed the one its cards start in.
export const directionOfGroup = (direction: PracticeDirection, groupId: GroupId): Direction =>
  direction !== 'mixed' ? direction : isGrammarGroup(groupId) ? 'cloze' : 'read';

// How far along a set is in the current direction and script, for the track cards.
export function groupProgress(state: State, groupId: GroupId): GroupProgress {
  const direction = directionOfGroup(state.settings.direction, groupId);
  const progress = { mastered: 0, learning: 0, total: 0 };
  for (const item of KANA) {
    if (item.group !== groupId || !supportsDirection(item, direction) || !inScript(item, state.settings.script))
      continue;
    progress.total++;
    const level = levelOf(state.stats[statKey(item, direction)]);
    if (level === 'mastered') progress.mastered++;
    else if (level !== 'new') progress.learning++;
  }
  return progress;
}

export interface DeckProgress {
  // Write and Match don't take words, so a deck shows its Read progress then.
  direction: Direction;
  total: number;
  mastered: number;
  // Seen but not mastered yet, the ones that need work included.
  learning: number;
  due: number;
}

// Where the learner is with an imported deck, in the direction being practised.
export const deckProgress = (state: State, deck: Deck, now = Date.now()): DeckProgress =>
  itemsProgress(state, deckItems(deck), now);

// Where the learner is with a list of words, such as a deck or the words saved from the Read tab.
export function itemsProgress(state: State, items: KanaItem[], now = Date.now()): DeckProgress {
  const practised = state.settings.direction === 'mixed' ? 'read' : state.settings.direction;
  const direction = items.every(item => supportsDirection(item, practised)) ? practised : 'read';
  const progress = { direction, total: items.length, mastered: 0, learning: 0, due: 0 };
  for (const item of items) {
    const key = statKey(item, direction);
    const level = levelOf(state.stats[key]);
    if (level === 'mastered') progress.mastered++;
    else if (level !== 'new') progress.learning++;
    if (isDue(state.stats, key, now)) progress.due++;
  }
  return progress;
}

export const groupSelection = (state: State, groupId: GroupId): 'all' | 'some' | 'none' => {
  const ids = ROW_INFO.filter(row => row.group === groupId).map(row => row.id);
  const count = ids.filter(id => state.settings.rows.includes(id)).length;
  return count === ids.length ? 'all' : count ? 'some' : 'none';
};

export const rowsSummary = (state: State): string =>
  GROUPS.map(group => {
    const ids = ROW_INFO.filter(row => row.group === group.id).map(row => row.id);
    const count = ids.filter(id => state.settings.rows.includes(id)).length;
    if (!count) return null;
    return count === ids.length ? group.label : `${group.label} ${count}/${ids.length}`;
  })
    .filter(Boolean)
    .join(', ');

export const BACKUP_EVERY = 30 * DAY;
export const FIRST_BACKUP_AFTER = 7 * DAY;

export const markBackedUp = (state: State, now: number): State => ({ ...state, lastBackup: now });

// Browsers may clear site storage, so after a week of practice, and then every month, the home screen asks for an export.
export function backupDue(state: State, now: number): boolean {
  if (state.lastBackup) return now - state.lastBackup >= BACKUP_EVERY;
  const firstDay = Object.keys(state.days).sort()[0];
  return firstDay !== undefined && now - dateOf(firstDay).getTime() >= FIRST_BACKUP_AFTER;
}

export function backupStatus(state: State, now: number): string {
  if (!state.lastBackup) return 'Not backed up yet.';
  const days = Math.floor((now - state.lastBackup) / DAY);
  if (days < 1) return 'Last backed up today.';
  return `Last backed up ${days} day${days === 1 ? '' : 's'} ago.`;
}

// Days from this device and every device it syncs with, added up.
const combined = new WeakMap<State, Days>();
export function combinedDays(state: State): Days {
  const logs = Object.values(state.deviceDays);
  if (!logs.length) return state.days;
  let days = combined.get(state);
  if (!days) {
    days = addDays([state.days, ...logs]);
    combined.set(state, days);
  }
  return days;
}

export const clearMistakes = (state: State, now = Date.now()): State => ({
  ...state,
  mistakes: [],
  mistakesClearedAt: now,
});

// Imported decks are kept: they are the material, not the progress.
export const resetProgress = (state: State, now = Date.now()): State => ({
  ...defaultState(),
  settings: state.settings,
  settingsChangedAt: state.settingsChangedAt,
  resetAt: now,
  decks: state.decks,
  deletedDecks: state.deletedDecks,
  saved: state.saved,
});

// Adds an imported deck and picks its row, so Continue practises it.
export function addDeck(state: State, deck: Deck, now = Date.now()): State {
  if (state.decks.length >= MAX_DECKS) throw new Error(`You can keep up to ${MAX_DECKS} decks. Delete one first.`);
  return {
    ...updateSettings(state, { rows: [...state.settings.rows, deckRowId(deck)] }, now),
    decks: [...state.decks, deck],
  };
}

// Replaces a deck's words with those of a new version of it. Words whose kana and kanji are unchanged keep their cards
// and progress; the cards and mistakes of words that are gone go too.
export function updateDeck(state: State, deckId: string, words: DeckWord[], now = Date.now()): State {
  const decks = state.decks.map(deck => (deck.id === deckId ? { ...deck, words, updatedAt: now } : deck));
  const updated = decks.find(deck => deck.id === deckId);
  if (!updated) return state;
  const cards = new Set(deckItems(updated).map(item => item.id));
  const gone = (id: string) => deckOfItem(id) === deckId && !cards.has(id);
  return {
    ...state,
    decks,
    stats: Object.fromEntries(Object.entries(state.stats).filter(([key]) => !gone(parseStatKey(key).kana))),
    mistakes: state.mistakes.filter(mistake => !gone(mistake.kana)),
    suspensions: Object.fromEntries(Object.entries(state.suspensions).filter(([id]) => !gone(id))),
  };
}

// Deletes a deck with its cards and mistakes. Without it no rows may be left, so the basic kana come back.
export function deleteDeck(state: State, deckId: string, now = Date.now()): State {
  const inDeck = (id: string) => deckOfItem(id) === deckId;
  const rows = state.settings.rows.filter(row => row !== deckRowId({ id: deckId }));
  const withoutRow =
    rows.length === state.settings.rows.length
      ? state
      : updateSettings(state, { rows: rows.length ? rows : defaultRows() }, now);
  return {
    ...withoutRow,
    decks: state.decks.filter(deck => deck.id !== deckId),
    deletedDecks: { ...state.deletedDecks, [deckId]: now },
    stats: Object.fromEntries(Object.entries(state.stats).filter(([key]) => !inDeck(parseStatKey(key).kana))),
    mistakes: state.mistakes.filter(mistake => !inDeck(mistake.kana)),
    suspensions: Object.fromEntries(Object.entries(state.suspensions).filter(([id]) => !inDeck(id))),
  };
}
