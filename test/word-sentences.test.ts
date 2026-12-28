import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  type Candidate,
  englishStems,
  findUse,
  locate,
  meaningOf,
  meaningScore,
  readIndex,
  readingBetween,
  readTranscription,
  type Target,
  toHiragana,
} from '../scripts/pick-sentences.ts';
import { versionOf } from '../scripts/site.ts';
import { registerDecks } from '../src/decks.ts';
import { EXAMPLES_SHOWN, examplesOf, spellingOf } from '../src/examples.ts';
import { parseSentence, readingOf } from '../src/furigana.ts';
import { getKana, isWord, KANA } from '../src/kana.ts';
import '../src/kanji.ts';
import { segmentsMarkup } from '../src/ui/grammar.ts';
import { html, toMarkup } from '../src/ui/html.ts';
import { loadWordSentences } from '../src/word-sentences.ts';
import { WORD_SENTENCES } from '../src/word-sentences-data.ts';

const textsOf = (id: string) => examplesOf(getKana(id)).map(sentence => sentence.text);

test('the app works without the sentences and gets them once they have loaded', async () => {
  const word = KANA.find(item => item.kanji === '靴下');
  assert.ok(word);
  assert.deepEqual(examplesOf(word), []);
  const loading = loadWordSentences();
  assert.equal(loadWordSentences(), loading);
  await loading;
  assert.ok(examplesOf(word).length > 0);
  assert.ok(examplesOf(word).every(sentence => sentence.text.includes('靴下') && sentence.english));
});

test('nearly every word has a sentence, and all of the N5 and N4 ones but a misprint in the source list', () => {
  const covered = new Set(WORD_SENTENCES.flatMap(([, , words]) => words.split(' ')));
  const without = (group: string) => KANA.filter(item => item.group === group && !covered.has(item.id));
  assert.deepEqual(
    [...without('n5'), ...without('n4'), ...without('words'), ...without('sokuon')].map(item => item.id),
    ['ラジオカセ'],
  );
  assert.ok(without('n3').length < 150);
  assert.ok(without('n2').length < 260);
  assert.ok(without('n1').length < 580);
});

test('the sentences belong to word cards, and are read as the card is', () => {
  const words = new Map(KANA.filter(isWord).map(item => [item.id, item]));
  for (const [markup, english, ids] of WORD_SENTENCES) {
    const segments = parseSentence(markup);
    assert.ok(english.length > 1, markup);
    // Every kanji has its reading over it.
    for (const { text, reading } of segments) assert.ok(reading ?? !/\p{Script=Han}/u.test(text), markup);
    const read = toHiragana(readingOf(segments));
    for (const id of ids.split(' ')) {
      const item = words.get(id);
      assert.ok(item, `${id} in ${markup}`);
      const kana = toHiragana(item.kana).replace(/(?<=..)する$/, '');
      // 来る, する and いい change from their first sound on.
      const start = /^(くる|する|いい)$/.test(kana) ? '' : kana.length > 1 ? kana.slice(0, -1) : kana;
      assert.ok(read.includes(start), `${id} in ${markup}`);
    }
  }
});

test('nothing unsuitable is in them', () => {
  for (const [markup, english] of WORD_SENTENCES) {
    assert.doesNotMatch(english, /\b(sex|rape|suicide|murder(ed)?|kill(ed|s)?|want to die|kiss(ed)?|naked)\b/i, markup);
  }
});

test('a word card shows its own sentences first, never the same one twice', () => {
  const texts = textsOf('みず');
  assert.ok(texts.length > 0 && texts.length <= EXAMPLES_SHOWN);
  assert.equal(new Set(texts).size, texts.length);
  const own = WORD_SENTENCES.find(([, , ids]) => ids.split(' ').includes('みず'));
  assert.ok(own);
  assert.equal(
    texts[0],
    parseSentence(own[0])
      .map(segment => segment.text)
      .join(''),
  );
});

test('kanji and imported words find them too', () => {
  assert.equal(textsOf('庫').length, EXAMPLES_SHOWN);
  registerDecks([
    {
      id: 'abc',
      name: 'Mine',
      words: [{ kana: 'れいぞうこ', kanji: '冷蔵庫', meaning: 'fridge' }],
      addedAt: 1,
      updatedAt: 1,
    },
  ]);
  const imported = KANA.find(item => item.group === 'custom');
  assert.ok(imported);
  assert.ok(examplesOf(imported).every(sentence => sentence.text.includes('冷蔵庫')));
  assert.ok(examplesOf(imported).length > 0);
  registerDecks([]);
});

const candidate = (transcription: string, english: string, index = ''): Candidate => {
  const read = readTranscription(transcription);
  assert.ok(read, transcription);
  return { ...read, id: 1, english, englishId: 2, tokens: readIndex(index), quality: 0 };
};
const target = (id: string): Target => {
  const item = getKana(id);
  return { item, spelling: spellingOf(item), level: 5, meaning: meaningOf(item) };
};
const uses = (id: string, sentence: Candidate) => findUse(target(id), sentence, locate(sentence)) !== null;

test('Tatoeba’s readings are understood', () => {
  const read = readTranscription('[子供|こ|ども]は[今日|きょう]、7[時|じ]に[起|お]きた。');
  assert.equal(read?.text, '子供は今日、7時に起きた。');
  assert.equal(read.markup, '{子供|こども}は{今日|きょう}、7{時|じ}に{起|お}きた。');
  assert.equal(readingBetween(read, 0, 1), 'こ');
  // 今日 has one reading for both kanji, so 今 alone has none.
  assert.equal(readingBetween(read, 3, 4), null);
  assert.equal(readingBetween(read, 3, 5), 'きょう');
  assert.equal(readTranscription('子供は[起|お]きた。'), null);
});

test('Tatoeba’s index is understood', () => {
  assert.deepEqual(readIndex('直ぐに{すぐに} 戻る(もどる)[01]{戻ります}~'), [
    { word: '直ぐに', surface: 'すぐに', checked: false },
    { word: '戻る', reading: 'もどる', surface: '戻ります', checked: true },
  ]);
});

test('a sentence is only used for a word it really has', () => {
  assert.ok(uses('だいがく', candidate('[大学|だい|がく]に[行|い]く。', 'I go to university.')));
  // 大学 isn't a word of its own in 大学生.
  assert.ok(!uses('だいがく', candidate('[大学生|だい|がく|せい]です。', 'I am a university student.')));
  // The same kanji with another reading is another word.
  assert.ok(!uses('ひと', candidate('[三人|さん|にん]います。', 'There are three people.')));
  assert.ok(uses('しろい', candidate('[雪|ゆき]は[白|しろ]かった。', 'The snow was white.')));
  assert.ok(!uses('しろい', candidate('[壁|かべ]は[白|しろ]だ。', 'The wall is white.')));
  // 続ける and 歩き回る aren't 続く and 回る.
  assert.ok(uses('つづく', candidate('[雨|あめ]が[続|つづ]いた。', 'The rain continued.')));
  assert.ok(!uses('つづく', candidate('[読|よ]み[続|つづ]けた。', 'I continued reading.')));
  assert.ok(!uses('まわる', candidate('[歩|ある]き[回|まわ]った。', 'I walked around.')));
});

test('a translation matches a meaning in other forms and spellings', () => {
  const score = (id: string, english: string) => meaningScore(meaningOf(getKana(id)), englishStems(english));
  assert.equal(score('いく', 'We went home.'), 1);
  assert.equal(score('たべる', 'She ate an apple.'), 1);
  assert.equal(score('かく', 'It was written in English.'), 1);
  assert.equal(score('みず', 'Two times seven is fourteen.'), 0);
});

test('the recordings’ cache gets a new name when a recording changes', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'kana-dojo-'));
  const file = join(folder, 'a.mp3');
  try {
    await writeFile(file, 'whistling');
    const before = await versionOf([file]);
    assert.equal(await versionOf([file]), before);
    await writeFile(file, 'softened');
    assert.notEqual(await versionOf([file]), before);
  } finally {
    await rm(folder, { recursive: true });
  }
});

test('numerals keep their reading, as ３ is みっ in ３つ', () => {
  const sentence = [{ text: '３', reading: 'みっ' }, { text: 'つください。' }];
  assert.equal(toMarkup(html`${segmentsMarkup(sentence, {})}`), '<ruby>３<rt>みっ</rt></ruby>つください。');
  assert.equal(toMarkup(html`${segmentsMarkup(sentence, null)}`), '３つください。');
});
