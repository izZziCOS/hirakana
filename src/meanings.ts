import { isGrammar, KANA } from './kana.ts';
import { SYNONYMS } from './synonyms.ts';
import type { KanaItem } from './types.ts';
import { codePoints } from './util.ts';

// "To eat", "eat" and "Eat (food)" all count as the same meaning.
const tidy = (meaning: string): string =>
  meaning
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .trim()
    .replace(/^(to|a|an|the)\s+/, '');

export const meaningKey = (meaning: string): string => tidy(meaning).replace(/[^\p{L}\p{N}]/gu, '');

// Words that mean something else without their s: "new" isn't "news".
const NOT_PLURAL = new Set([
  ...['news', 'arms', 'goods', 'customs', 'glasses', 'besides', 'irons', 'means', 'remains', 'greens', 'looks'],
  ...['always', 'perhaps', 'sometimes', 'nowadays', 'afterwards', 'towards', 'as', 'has', 'was', 'its', 'yes'],
]);

// The word lists write some verbs as "begins" and some nouns as "cars", so an ending -s doesn't count.
function withoutS(word: string): string {
  if (word.length < 4 || NOT_PLURAL.has(word) || /(ss|us|is)$/.test(word)) return word;
  if (/[^aeiou]ies$/.test(word) && word.length > 4) return `${word.slice(0, -3)}y`;
  if (/(s|x|z|ch|sh|o)es$/.test(word) && !/(shoes|toes)$/.test(word)) return word.slice(0, -2);
  return word.endsWith('s') ? word.slice(0, -1) : word;
}

// The meaning without the endings and small words that don't change it: "to be late" and "late", "begins" and "begin".
const looseKey = (meaning: string): string =>
  tidy(meaning)
    .replace(/^be\s+(?=\S)/, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map(withoutS)
    .join('');

// The other words accepted for each word.
const synonyms = new Map<string, Set<string>>();
for (const line of SYNONYMS) {
  const [left = [], right = left] = line.split('>').map(side => side.split(',').map(looseKey));
  for (const own of left) synonyms.set(own, new Set([...(synonyms.get(own) ?? []), ...right]));
}

// Whether a meaning is one of the item's own, give or take an ending or a common synonym.
export function meansSame(item: KanaItem, meaning: string): boolean {
  const key = meaningKey(meaning);
  if (!key) return false;
  const loose = looseKey(meaning);
  return (item.meanings ?? []).some(own => {
    const ownLoose = looseKey(own);
    return meaningKey(own) === key || ownLoose === loose || synonyms.get(ownLoose)?.has(loose) === true;
  });
}

// How many letters have to be added, left out, changed or swapped with the next one to turn one text into the other.
export function editDistance(a: string, b: string): number {
  const from = codePoints(a);
  const to = codePoints(b);
  let beforeLast: number[] = [];
  let last = Array.from({ length: to.length + 1 }, (_, j) => j);
  for (let i = 1; i <= from.length; i++) {
    const row = [i];
    for (let j = 1; j <= to.length; j++) {
      const same = from[i - 1] === to[j - 1];
      let best = Math.min((last[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (last[j - 1] ?? 0) + (same ? 0 : 1));
      const swapped = i > 1 && j > 1 && from[i - 1] === to[j - 2] && from[i - 2] === to[j - 1];
      if (swapped) best = Math.min(best, (beforeLast[j - 2] ?? 0) + 1);
      row[j] = best;
    }
    beforeLast = last;
    last = row;
  }
  return last[to.length] ?? 0;
}

// Every meaning in the lists, so a word that is right for another card isn't taken for a typo: horse for house. It is
// made again when cards are added or removed, as the kanji and imported decks are.
let known = new Set<string>();
let knownSize = -1;
function isKnownMeaning(key: string): boolean {
  if (knownSize !== KANA.length) {
    knownSize = KANA.length;
    known = new Set(KANA.flatMap(item => (isGrammar(item) ? [] : (item.meanings ?? []).map(meaningKey))));
  }
  return known.has(key);
}

const TYPO_LENGTH = 5;
const LONG_LENGTH = 9;

// A slip of the fingers: one letter out in a word of five or more, two in a long one, with the first letter right.
function isTypo(item: KanaItem, typed: string): boolean {
  const key = meaningKey(typed);
  if (isKnownMeaning(key)) return false;
  return (item.meanings ?? []).some(meaning => {
    const own = meaningKey(meaning);
    if (own.length < TYPO_LENGTH || own[0] !== key[0] || /\p{N}/u.test(own + key)) return false;
    const allowed = own.length >= LONG_LENGTH ? 2 : 1;
    return Math.abs(own.length - key.length) <= allowed && editDistance(own, key) <= allowed;
  });
}

export const acceptsMeaning = (item: KanaItem, typed: string): boolean => meansSame(item, typed) || isTypo(item, typed);
