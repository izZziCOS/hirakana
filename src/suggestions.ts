import { GROUPS, TRACKS } from './data.ts';
import { inScript, isKanjiGroup, KANA, parseStatKey, ROW_INFO, supportsDirection, toKatakana } from './kana.ts';
import { neverSeen } from './session.ts';
import { groupSelection } from './state.ts';
import type { GroupId, PracticeDirection, ScriptSetting, Settings, State, Track } from './types.ts';
import { unique } from './util.ts';

export const MAX_SUGGESTIONS = 4;

// Something to go on to once every card picked has been introduced, and the settings that start it.
export interface Suggestion {
  id: string;
  label: string;
  detail: string;
  changes: Partial<Settings>;
}

const cards = (count: number): string => `${count.toLocaleString('en')} card${count === 1 ? '' : 's'}`;

const unseenIn = (state: State, groupId: GroupId, script: ScriptSetting = state.settings.script): number =>
  KANA.filter(item => item.group === groupId && inScript(item, script) && neverSeen(state.stats, item)).length;

// Turns a set on. When none of its cards can be practised in the direction picked, practice becomes mixed, which takes
// every kind of card.
function addSet(state: State, groupId: GroupId): Suggestion | null {
  const count = unseenIn(state, groupId);
  const group = GROUPS.find(candidate => candidate.id === groupId);
  const selection = groupSelection(state, groupId);
  if (!group || !count || selection === 'all') return null;
  const { rows, direction, script } = state.settings;
  const fits = direction === 'mixed' || KANA.some(item => item.group === groupId && supportsDirection(item, direction));
  const inKana = (text: string) => (script === 'katakana' ? toKatakana(text) : text);
  return {
    id: groupId,
    label: selection === 'some' ? `The rest of ${group.label}` : group.label,
    detail: `${isKanjiGroup(groupId) ? group.hint : inKana(group.hint)} · ${cards(count)}`,
    changes: {
      rows: unique([...rows, ...ROW_INFO.filter(row => row.group === groupId).map(row => row.id)]),
      ...(fits ? {} : { direction: 'mixed' as const }),
    },
  };
}

// The sets picked stay on in both scripts, so what has been learned keeps coming back for review.
function otherScript(state: State): Suggestion | null {
  const { script } = state.settings;
  if (script === 'both') return null;
  const other = script === 'hiragana' ? 'katakana' : 'hiragana';
  const count = unseenIn(state, 'basic', other);
  if (!count) return null;
  return {
    id: other,
    label: other === 'katakana' ? 'Katakana' : 'Hiragana',
    detail: `${other === 'katakana' ? 'ア–ン' : 'あ–ん'}, the same sounds · ${cards(count)}`,
    changes: { script: 'both' },
  };
}

// Mixed practice brings up the directions already used, so someone who has only read is pointed to recall first.
function otherDirection(state: State): Suggestion | null {
  const used = new Set(Object.keys(state.stats).map(key => parseStatKey(key).direction as PracticeDirection));
  used.delete('cloze');
  if (state.settings.direction === 'mixed') return null;
  if (used.size > 1) {
    return {
      id: 'mixed',
      label: 'Mixed practice',
      detail: 'Every direction you use, in one session',
      changes: { direction: 'mixed' },
    };
  }
  if (state.settings.direction !== 'read') return null;
  return {
    id: 'recall',
    label: 'Recall',
    detail: 'The other way round: from the sound or meaning to the kana',
    changes: { direction: 'recall' },
  };
}

// The set after the furthest one picked in a track that goes level by level.
function nextLevel(state: State, id: Track['id']): GroupId | undefined {
  const groups = TRACKS.find(track => track.id === id)?.groups ?? [];
  const furthest = groups.findLastIndex(group => groupSelection(state, group) !== 'none');
  return furthest === -1 ? undefined : groups[furthest + 1];
}

// What to go on to, the most useful first.
export function suggestions(state: State, limit = MAX_SUGGESTIONS): Suggestion[] {
  const picked = (groupId: GroupId) => groupSelection(state, groupId) !== 'none';
  const sets = (...groupIds: (GroupId | undefined)[]) =>
    groupIds.flatMap(id => (id && id !== 'custom' ? [addSet(state, id)] : []));
  const kana = TRACKS.find(track => track.id === 'kana')?.groups ?? [];
  const learningKana = kana.some(picked);
  const learningWords = (['words', 'n5'] as const).some(picked);
  const found = [
    ...sets(...GROUPS.map(group => group.id).filter(id => groupSelection(state, id) === 'some')),
    ...(learningKana ? sets('dakuten') : []),
    learningKana ? otherScript(state) : null,
    ...(learningKana ? sets('words') : []),
    otherDirection(state),
    ...(learningKana ? sets('yoon', 'sokuon', 'extended') : []),
    ...(learningWords ? sets('n5', 'k5', 'g5') : []),
    ...sets(nextLevel(state, 'vocabulary'), nextLevel(state, 'kanji'), nextLevel(state, 'grammar')),
  ].filter(suggestion => suggestion !== null);
  return found.filter((entry, i) => found.findIndex(other => other.id === entry.id) === i).slice(0, limit);
}
