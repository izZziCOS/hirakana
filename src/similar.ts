import { editDistance } from './meanings.ts';
import type { KanaItem } from './types.ts';
import { codePoints, type Random } from './util.ts';

type WordKind = 'verb' | 'adjective' | 'other';

// What kind of word it is, as far as its spelling and meaning show; the lists don't say.
export function kindOf({ kana, kanji, meanings = [] }: KanaItem): WordKind {
  if (/[うくぐすつぬぶむる]$/.test(kana)) {
    if (
      meanings.some(meaning => /^to\s/i.test(meaning)) ||
      /\p{Script=Han}[ぁ-ん]*[うくぐすつぬぶむる]$/u.test(kanji ?? '')
    )
      return 'verb';
  }
  const adjective = kanji ? /\p{Script=Han}[ぁ-ん]*い$/u.test(kanji) : /^[ぁ-ん]{2,}い$/.test(kana);
  return adjective ? 'adjective' : 'other';
}

// From 0 for nothing in common to 1 for the same sound.
function soundLikeness(a: string, b: string): number {
  return 1 - editDistance(a, b) / Math.max(codePoints(a).length, codePoints(b).length, 1);
}

const sharesKanji = (a: KanaItem, b: KanaItem): boolean =>
  codePoints(a.kanji ?? '').some(char => /\p{Script=Han}/u.test(char) && b.kanji?.includes(char));

// What has to be told apart: how words sound or are written, or what they mean.
export type Contrast = 'sound' | 'meaning';

const WEIGHTS: Record<Contrast, { sound: number; length: number; kind: number; kanji: number; chance: number }> = {
  sound: { sound: 3, length: 1, kind: 0.75, kanji: 0.75, chance: 0.75 },
  meaning: { sound: 1, length: 0.25, kind: 2, kanji: 0.75, chance: 1.5 },
};

// The words easiest to mix up with this one first. Chance plays a part, so the same card doesn't always come with the
// same wrong answers.
export function mostAlike(item: KanaItem, others: KanaItem[], contrast: Contrast, random: Random): KanaItem[] {
  const weights = WEIGHTS[contrast];
  const kind = kindOf(item);
  const length = codePoints(item.kana).length;
  return others
    .map(other => {
      const apart = Math.abs(codePoints(other.kana).length - length);
      const score =
        weights.sound * soundLikeness(item.kana, other.kana) +
        weights.length * Math.max(0, 1 - apart / 3) +
        weights.kind * Number(kindOf(other) === kind) +
        weights.kanji * Number(sharesKanji(item, other)) +
        weights.chance * random();
      return { other, score };
    })
    .sort((a, b) => b.score - a.score)
    .map(({ other }) => other);
}
