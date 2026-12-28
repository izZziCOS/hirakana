import { recordingOf } from './audio.ts';
import { answerOf, buildChoices, isCorrectAnswer } from './choices.ts';
import { dayKey } from './days.ts';
import { deckRowId } from './decks.ts';
import { formatSeconds } from './format.ts';
import {
  DIRECTIONS,
  inScript,
  isGrammar,
  isWord,
  KANA,
  kanaVersion,
  parseStatKey,
  statKey,
  supportsDirection,
} from './kana.ts';
import { mixUpOf } from './mistakes.ts';
import {
  bringForward,
  heldBySibling,
  isDue,
  isDueReview,
  isReview,
  isSeen,
  keyedEntries,
  type LearningBatch,
  MAX_TIMED_MS,
  nextLearningBatch,
  outcomeFor,
  personalPace,
  pickEntry,
  slowThreshold,
  type Stats,
  spreadReviews,
  weightedPick,
} from './schedule.ts';
import { combinedDays, isSaved, isSuspended, recordAnswer, savedItems } from './state.ts';
import type {
  Card,
  CardKind,
  Direction,
  Drill,
  Entry,
  KanaItem,
  Mode,
  Outcome,
  PracticeDirection,
  Session,
  Settings,
  State,
} from './types.ts';
import { keepLast, type Random } from './util.ts';

export const ADVANCE_DELAY: Partial<Record<Outcome, number>> = { correct: 1200, slow: 2200 };
export const NEW_BATCH = 5;
export const REVIEW_BATCH = 25;
export const DRILL_SIZE = 12;
export const MAX_FOLLOW_UPS = 4;

export const newSession = (): Session => ({
  answered: 0,
  correct: 0,
  streak: 0,
  extra: false,
  bonusNew: 0,
  bonusReviews: 0,
  drill: null,
  card: null,
  undo: null,
  followUps: [],
  missed: [],
});

export const MAX_MISSED = 60;

// The latest miss first, each item once.
const withMissed = (missed: string[], id: string): string[] =>
  [id, ...missed.filter(other => other !== id)].slice(0, MAX_MISSED);

// Drilling the misses starts their list afresh, so the drill's own misses make the next one.
export const clearMissed = (session: Session): Session =>
  session.missed.length ? { ...session, missed: [] } : session;

export const startDrill = (session: Session, drill: Drill): Session => ({ ...session, drill });
export const endDrill = (session: Session): Session => (session.drill ? { ...session, drill: null } : session);
export const resetCard = (session: Session): Session => (session.card ? { ...session, card: null } : session);
export const learnMore = (session: Session): Session => ({ ...session, bonusNew: session.bonusNew + NEW_BATCH });
export const reviewMore = (session: Session): Session => ({
  ...session,
  bonusReviews: session.bonusReviews + REVIEW_BATCH,
});
export const practiseExtra = (session: Session): Session => ({ ...session, extra: true });

const PRACTICE_SETTINGS = ['script', 'mode', 'direction', 'newPerDay', 'reviewsPerDay'] as const;

export const affectsPractice = (before: Settings, after: Settings): boolean =>
  PRACTICE_SETTINGS.some(key => before[key] !== after[key]) || before.rows.join() !== after.rows.join();

export const effectiveMode = (settings: Settings, direction: PracticeDirection = settings.direction): Mode =>
  direction === 'match' ? 'choose' : settings.mode;

// Drills and anything else that needs one direction use reading when practice is mixed.
export const singleDirection = (direction: PracticeDirection): Direction =>
  direction === 'mixed' ? 'read' : direction;

// Grammar cards are only filled in, so a drill of nothing but grammar is filled in whatever else is practised.
export const drillDirection = (settings: Settings, drill: Drill): Direction =>
  drill.items.length > 0 && drill.items.every(isGrammar) ? 'cloze' : singleDirection(settings.direction);

// Where a card starts in mixed practice: reading, or filling in for grammar, which has no other direction.
const isFirstDirection = (direction: Direction): boolean => direction === 'read' || direction === 'cloze';

// Kanji and imported decks are practised whichever script is picked.
export function rowsPool({ rows, script }: Pick<Settings, 'rows' | 'script'>): KanaItem[] {
  const picked = new Set(rows);
  return KANA.filter(item => picked.has(item.rowId) && inScript(item, script));
}

export const activePool = (
  settings: Settings,
  direction: Direction = singleDirection(settings.direction),
): KanaItem[] => rowsPool(settings).filter(item => supportsDirection(item, direction));

// Mixed practice covers reading, filling in, and every other direction already practised.
export const mixedDirections = keepLast((stats: Stats): readonly Direction[] => {
  const used = new Set(Object.keys(stats).map(key => parseStatKey(key).direction));
  return DIRECTIONS.filter(direction => isFirstDirection(direction) || used.has(direction));
});

// A card can be listened to if it has a recording, or if the browser can speak Japanese.
const canHear = (item: KanaItem, direction: Direction, voice: boolean): boolean =>
  direction !== 'listen' || voice || recordingOf(item) !== undefined;

// The words of imported decks come first, the most recently imported deck first: they were imported to be studied.
function byDeck(decks: State['decks']): (item: KanaItem) => number {
  const rank = new Map(decks.map((deck, i) => [deckRowId(deck), decks.length - i]));
  return item => rank.get(item.rowId) ?? decks.length + 1;
}

// Listing every card of every set takes a while, and answering a card doesn't change the list, so it is kept until
// something it is made from changes, or cards themselves are added or removed.
const listEntries = (voice: boolean) => {
  // Words saved from the Read tab are practised whatever rows are picked, and come first: they were saved to learn.
  const inRows = keepLast(
    (
      rows: string[],
      script: Settings['script'],
      directions: string,
      decks: State['decks'],
      saved: State['saved'],
    ): readonly Entry[] => {
      const practised = DIRECTIONS.filter(direction => directions.split(' ').includes(direction));
      const rank = byDeck(decks);
      const chosen = savedItems({ saved });
      const chosenIds = new Set(chosen.map(item => item.id));
      const others = rowsPool({ rows, script })
        .filter(item => !chosenIds.has(item.id))
        .sort((a, b) => rank(a) - rank(b));
      return [...chosen, ...others].flatMap(item =>
        practised
          .filter(direction => supportsDirection(item, direction) && canHear(item, direction, voice))
          .map(direction => ({ item, direction })),
      );
    },
    kanaVersion,
  );
  const active = keepLast((entries: readonly Entry[], suspensions: State['suspensions']): readonly Entry[] =>
    entries.filter(entry => !isSuspended({ suspensions }, entry.item.id)),
  );
  return { inRows, active };
};
// The session bar counts every card, those that can't be heard in this browser included, so both lists are in use.
const LISTS = { withVoice: listEntries(true), withoutVoice: listEntries(false) };

function rowEntries({ settings, stats, decks, saved }: State, voice: boolean): readonly Entry[] {
  const directions = settings.direction === 'mixed' ? mixedDirections(stats) : [settings.direction];
  const { inRows } = voice ? LISTS.withVoice : LISTS.withoutVoice;
  return inRows(settings.rows, settings.script, directions.join(' '), decks, saved);
}

// The lists are shared, so they must not be changed.
export const practiceEntries = (state: State, voice = true): readonly Entry[] =>
  (voice ? LISTS.withVoice : LISTS.withoutVoice).active(rowEntries(state, voice), state.suspensions);

export const practiceKeys = (state: State, voice = true): string[] =>
  keyedEntries(practiceEntries(state, voice)).map(({ key }) => key);

const canRead = (stats: Stats, item: KanaItem): boolean => (stats[statKey(item, 'read')]?.box ?? 0) >= 2;

// In mixed practice a character is learned by reading it first; the other directions open up once it can be read.
const introducible = (state: State) => (entry: Entry) =>
  state.settings.direction !== 'mixed' || isFirstDirection(entry.direction) || canRead(state.stats, entry.item);

export const neverSeen = (stats: Stats, item: KanaItem): boolean =>
  DIRECTIONS.every(direction => !isSeen(stats, statKey(item, direction)));

// A grammar point is introduced with its first sentence; the others are new examples of something already met.
const needsIntro = (stats: Stats, item: KanaItem): boolean =>
  isGrammar(item) ? KANA.every(other => other.rowId !== item.rowId || neverSeen(stats, other)) : neverSeen(stats, item);

export const learnedToday = (state: State, now: number): number => combinedDays(state)[dayKey(now)]?.learned ?? 0;

export const newLimit = (state: State, session: Session): number => state.settings.newPerDay + session.bonusNew;

export const reviewedToday = (state: State, now: number): number => combinedDays(state)[dayKey(now)]?.reviews ?? 0;

// How many reviews today may still bring, the extra ones asked for on the "Done for today" screen included.
export function reviewsLeft(state: State, session: Session, now: number): number {
  const limit = state.settings.reviewsPerDay;
  return limit ? Math.max(0, limit + session.bonusReviews - reviewedToday(state, now)) : Infinity;
}

export interface TodaySummary {
  due: number;
  newLeft: number;
  // Reviews due now that the daily review limit holds back until tomorrow.
  held: number;
}

// What "Continue" will bring up: reviews due now and new cards still allowed today, in the picked rows.
export function todaySummary(state: State, session: Session, now: number): TodaySummary {
  const { stats } = state;
  let unseen = 0;
  let due = 0;
  let reviews = 0;
  for (const card of keyedEntries(practiceEntries(state))) {
    const seen = isSeen(stats, card.key);
    if ((seen && !isDue(stats, card.key, now)) || heldBySibling(card, stats, now)) continue;
    if (!seen) unseen++;
    else due++;
    if (isDueReview(stats, card.key, now)) reviews++;
  }
  const allowed = Math.min(reviews, reviewsLeft(state, session, now));
  return {
    due: due - reviews + allowed,
    newLeft: Math.min(unseen, Math.max(0, newLimit(state, session) - learnedToday(state, now))),
    held: reviews - allowed,
  };
}

// Past this many reviews due (or past the daily review limit, if there is one), the home screen offers to catch up.
export const CATCH_UP_AT = 100;

// How many reviews are due, if that is enough of a backlog to spread out.
export function backlog(state: State, now: number): number {
  const due = practiceKeys(state).filter(key => isDueReview(state.stats, key, now)).length;
  return due > (state.settings.reviewsPerDay || CATCH_UP_AT) ? due : 0;
}

// Spreads the reviews due now over the next few days, no more a day than the daily review limit.
export const catchUp = (state: State, now: number): State => ({
  ...state,
  stats: spreadReviews(state.stats, practiceKeys(state), now, { perDay: state.settings.reviewsPerDay }),
});

// The cards still being learned that come back next, to wait for or finish now.
export const learningBatch = (state: State, now: number, voice = true): LearningBatch | null =>
  nextLearningBatch(state.stats, practiceKeys(state, voice), now);

export const finishNow = (state: State, now: number): State => ({
  ...state,
  stats: bringForward(state.stats, learningBatch(state, now)?.keys ?? [], now),
});

export function emptyMessage(settings: Settings, drill: Drill | null): string {
  if (drill) return 'None of the drilled characters can be practised in this direction.';
  if (!rowsPool(settings).length)
    return `None of the rows you picked exist in ${settings.script}. Choose more rows on the home screen.`;
  if (settings.direction === 'match') {
    return 'Matching needs characters that exist in both scripts. Words and loanword katakana can only be read.';
  }
  if (settings.direction === 'meaning')
    return 'Meaning mode is for kanji and words. Choose some of those rows on the home screen.';
  if (settings.direction === 'cloze') return 'Fill in is for grammar. Choose some grammar rows on the home screen.';
  if (settings.direction === 'write')
    return 'Writing works with single kana and kanji. Choose some of those rows on the home screen.';
  return 'Kanji can be practised in Read or Meaning mode, words in every mode but Match and Write, and grammar in Fill in. Choose more rows on the home screen.';
}

export const NO_VOICE_MESSAGE =
  'None of these cards has a recording, and this browser has no Japanese voice. Choose kana or JLPT N5 words, install a voice in your system’s speech settings, or practise another direction.';

export const ALL_SUSPENDED_MESSAGE =
  'Every card you picked is suspended. Resume some on the Mistakes tab, or choose more rows.';

export type NextStep =
  | { status: 'card'; item: KanaItem; kind: CardKind; direction: Direction; choices: string[]; intro: boolean }
  | { status: 'done' }
  | { status: 'empty'; message: string };

interface NextOptions {
  now: number;
  random?: Random;
  // Whether the browser can speak Japanese; without it only cards with a recording can be listened to.
  voice?: boolean;
}

export function chooseNext(
  state: State,
  session: Session,
  { now, random = Math.random, voice = true }: NextOptions,
): NextStep {
  const { settings, stats } = state;
  const currentItem = session.card?.item ?? null;
  const entries = practiceEntries(state, voice);
  const drilled = session.drill ? drillDirection(settings, session.drill) : singleDirection(settings.direction);
  const drillItems =
    session.drill?.items.filter(item => supportsDirection(item, drilled) && canHear(item, drilled, voice)) ?? [];
  const followUp = session.drill
    ? undefined
    : session.followUps.find(entry => entry.item !== currentItem && !isSuspended(state, entry.item.id));

  let pick: { item: KanaItem; kind: CardKind; direction: Direction } | null;
  if (session.drill) {
    const item = weightedPick(drillItems, stats, currentItem, { direction: drilled, random });
    pick = item ? { item, kind: 'drill', direction: drilled } : null;
  } else if (followUp) {
    pick = { ...followUp, kind: 'contrast' };
  } else {
    const allowNew = learnedToday(state, now) < newLimit(state, session);
    const canIntroduce = introducible(state);
    const reviews = reviewsLeft(state, session, now) > 0;
    const chosen = (entry: Entry) => isSaved(state, entry.item.id);
    pick = pickEntry({
      entries,
      stats,
      currentItem,
      now,
      allowNew,
      canIntroduce,
      reviewsLeft: reviews,
      random,
      chosen,
    });
  }

  if (!pick) {
    // Everything left is reviews the daily limit holds back.
    if (!session.drill && entries.length) return { status: 'done' };
    if (!session.drill && rowEntries(state, voice).length) return { status: 'empty', message: ALL_SUSPENDED_MESSAGE };
    if (!session.drill && !voice && settings.direction === 'listen' && rowEntries(state, true).length) {
      return { status: 'empty', message: NO_VOICE_MESSAGE };
    }
    return { status: 'empty', message: emptyMessage(settings, session.drill) };
  }

  const struggling = () => keyedEntries(entries).some(({ key }) => stats[key]?.box === 1);
  if (pick.kind === 'ahead' && !session.extra && !struggling()) return { status: 'done' };

  const { direction } = pick;
  const choices =
    effectiveMode(settings, direction) === 'choose' && direction !== 'write'
      ? buildChoices(pick.item, { direction, pool: activePool(settings, direction), drillItems, random })
      : [];
  const intro = settings.introduce && pick.kind === 'new' && needsIntro(stats, pick.item);
  return { status: 'card', ...pick, choices, intro };
}

export function showCard(session: Session, step: NextStep, shownAt: number, untimed = false): Session {
  if (step.status !== 'card') return { ...session, card: null };
  const { item, kind, direction, choices, intro } = step;
  const followUps =
    kind === 'contrast'
      ? session.followUps.filter(entry => entry.item !== item || entry.direction !== direction)
      : session.followUps;
  return {
    ...session,
    undo: null,
    followUps,
    card: {
      item,
      kind,
      direction,
      intro,
      choices,
      answered: false,
      revealed: false,
      untimed,
      shownAt,
      outcome: null,
      given: null,
    },
  };
}

// After a mix-up both characters come back within the next few cards: the one picked by mistake, then the right one.
export function queueContrast(followUps: Entry[], card: Card, given: string | null, now: number): Entry[] {
  const mixUp = given ? mixUpOf({ kana: card.item.id, given, at: now, direction: card.direction }) : null;
  if (!mixUp) return followUps;
  const [item, other] = mixUp;
  const added = [other, item]
    .filter(entry => supportsDirection(entry, card.direction))
    .map(entry => ({ item: entry, direction: card.direction }));
  const isAdded = (entry: Entry) => added.some(next => next.item === entry.item && next.direction === entry.direction);
  return [...followUps.filter(entry => !isAdded(entry)), ...added].slice(-MAX_FOLLOW_UPS);
}

// Ends the introduction of a new character. It counts as learned and comes back as a review a minute later.
export function finishIntro(state: State, session: Session, now: number): { state: State; session: Session } | null {
  const { card } = session;
  if (!card?.intro || card.answered) return null;
  const { item, direction } = card;
  return {
    state: recordAnswer(state, { item, direction, outcome: 'peeked', given: null, ms: null, now, run: session.streak }),
    session: { ...session, undo: null, card: { ...card, answered: true, outcome: 'peeked' } },
  };
}

const updateCard = (session: Session, change: Partial<Card>): Session =>
  session.card && !session.card.answered ? { ...session, card: { ...session.card, ...change } } : session;

export const revealCard = (session: Session): Session =>
  session.card?.revealed ? session : updateCard(session, { revealed: true });

export const markUntimed = (session: Session): Session =>
  session.card?.untimed ? session : updateCard(session, { untimed: true });

export function answerTiming(card: Card, clock: number): number | null {
  const elapsed = clock - card.shownAt;
  return card.untimed || elapsed > MAX_TIMED_MS ? null : elapsed;
}

function countAnswer(session: Session, outcome: Outcome): Session {
  if (outcome === 'correct' || outcome === 'slow') {
    return { ...session, answered: session.answered + 1, correct: session.correct + 1, streak: session.streak + 1 };
  }
  if (outcome === 'wrong') return { ...session, answered: session.answered + 1, streak: 0 };
  return session;
}

export interface AnswerResult {
  state: State;
  session: Session;
  outcome: Outcome;
  isCorrect: boolean;
  ms: number | null;
}

interface AnswerOptions {
  now: number;
  clock: number;
}

export function submitAnswer(
  state: State,
  session: Session,
  given: string | null,
  { now, clock }: AnswerOptions,
): AnswerResult | null {
  const { card } = session;
  if (!card || card.answered) return null;
  const { item, direction } = card;
  const ms = answerTiming(card, clock);
  const isCorrect = isCorrectAnswer(item, direction, given);
  // Speed only counts once a card has reached its reviews; before that it is still being learned.
  const timed = state.settings.speedCheck !== 'off' && isReview(state.stats[statKey(item, direction)]);
  const pace = timed ? personalPace(state.stats, direction, isWord(item)) : null;
  const threshold = timed ? slowThreshold(item, effectiveMode(state.settings, direction), direction, pace) : Infinity;
  const outcome = outcomeFor({ isCorrect, revealed: card.revealed, ms, threshold });
  const nextSession: Session = {
    ...countAnswer(session, outcome),
    card: { ...card, answered: true, outcome, given },
    undo: { state, session, clock },
    followUps:
      outcome === 'wrong' && !session.drill ? queueContrast(session.followUps, card, given, now) : session.followUps,
    missed: outcome === 'wrong' || outcome === 'peeked' ? withMissed(session.missed, item.id) : session.missed,
  };
  const nextState = recordAnswer(state, {
    item,
    direction,
    outcome,
    given,
    ms,
    now,
    run: nextSession.streak,
    picked: card.choices.length > 0,
  });
  return {
    state: nextState,
    session: nextSession,
    outcome,
    isCorrect,
    ms,
  };
}

export function undoAnswer(session: Session, clock: number): { state: State; session: Session } | null {
  const { undo } = session;
  if (!undo?.session.card) return null;
  return {
    state: undo.state,
    session: { ...undo.session, card: { ...undo.session.card, shownAt: clock, untimed: false } },
  };
}

export function canForgiveTypo(state: State, session: Session): boolean {
  const { card, undo } = session;
  return Boolean(
    undo &&
    card?.outcome === 'wrong' &&
    card.given &&
    effectiveMode(state.settings, card.direction) === 'type' &&
    card.direction !== 'write' &&
    !card.revealed,
  );
}

export function forgiveTypo(state: State, session: Session, now: number): AnswerResult | null {
  const { card, undo } = session;
  if (!card || !undo || !canForgiveTypo(state, session)) return null;
  const answer = answerOf(card.item, card.direction);
  return submitAnswer(undo.state, undo.session, answer, { now, clock: undo.clock });
}

export interface GoalProgress {
  goal: number;
  done: number;
  reached: boolean;
}

export function goalProgress(settings: Settings, session: Session): GoalProgress | null {
  if (!settings.goal) return null;
  return { goal: settings.goal, done: session.answered, reached: session.answered >= settings.goal };
}

export const justReachedGoal = (settings: Settings, before: Session, after: Session): boolean =>
  settings.goal > 0 && before.answered < settings.goal && after.answered >= settings.goal;

interface FeedbackNoteInput {
  outcome: Outcome;
  ms: number | null;
  nextReview: string;
}

export function feedbackNote({ outcome, ms, nextReview }: FeedbackNoteInput): string {
  const timing = ms === null ? '' : ` (${formatSeconds(ms)})`;
  if (outcome === 'peeked') return 'You peeked, so it isn’t scored and will come back in a minute.';
  if (outcome === 'slow') return `Right, but slow${timing}, so its gap grows less. Next review ${nextReview}.`;
  if (outcome === 'correct') return `Next review ${nextReview}${ms === null ? '' : ` · ${formatSeconds(ms)}`}`;
  return `Next review ${nextReview}`;
}
