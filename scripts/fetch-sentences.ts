// Chooses an example sentence or two for every word card from Tatoeba (https://tatoeba.org) and writes
// src/word-sentences-data.ts, with the authors in vendor/sentences/SOURCES.tsv. Needs bzip2.
//
//   node scripts/fetch-sentences.ts [folder]
//
// The exports (about 150 MB) are kept in the folder and not downloaded again; without one, a temporary folder is used.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { spellingOf } from '../src/examples.ts';
import { isWord, KANA } from '../src/kana.ts';
import { KANJI_DATA } from '../src/kanji-data.ts';
import '../src/kanji.ts';
import { OWN_SENTENCES, SKIPPED } from './own-sentences.ts';
import {
  type Candidate,
  englishStems,
  findUse,
  fit,
  type Levels,
  likeness,
  locate,
  meaningOf,
  meaningScore,
  readIndex,
  readingBetween,
  readTranscription,
  type Target,
  toHiragana,
} from './pick-sentences.ts';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = join(ROOT, 'src', 'word-sentences-data.ts');
const CREDITS = join(ROOT, 'vendor', 'sentences');
const EXPORTS = 'https://downloads.tatoeba.org/exports';
const FILES = {
  japanese: 'per_language/jpn/jpn_sentences_detailed.tsv.bz2',
  english: 'per_language/eng/eng_sentences_detailed.tsv.bz2',
  links: 'per_language/jpn/jpn-eng_links.tsv.bz2',
  readings: 'per_language/jpn/jpn_transcriptions.tsv.bz2',
  japaneseSkills: 'per_language/jpn/jpn_user_languages.tsv.bz2',
  englishSkills: 'per_language/eng/eng_user_languages.tsv.bz2',
  index: 'jpn_indices.tar.bz2',
  reviews: 'users_sentences.csv',
};

const MAX_JAPANESE = 40;
const MAX_ENGLISH = 100;
const TRANSLATIONS = 3;
// Beginners get two sentences for a word, the longer lists one.
const wanted = (level: number): number => (level >= 4 ? 2 : 1);
// Below this a sentence does more harm than good: the wrong sense, or far too hard for the word's level.
const minFit = (level: number): number => (level >= 4 ? 2 : -1);

// Tatoeba takes sentences about anything. These don't belong in a study app.
const UNSUITABLE =
  /\b(sex\w*|rap(e|ed|ist|ing)|porn\w*|nud(e|ity)|naked|breasts?|boobs?|penis|vagina|orgasm|condoms?|prostitut\w*|whores?|sluts?|bitch\w*|bastards?|fuck\w*|shit\w*|damn\w*|asshole|ass|crap|piss\w*|kill\w*|murder\w*|suicid\w*|hang(ed)? (him|her|my)self|corpses?|stab(bed)?|strangl\w*|tortur\w*|behead\w*|massacre\w*|genocide|terroris\w*|bomb\w*|nazis?|hitler|jews?|negro\w*|jap|japs|gays?|lesbians?|homosexual\w*|cocaine|heroin|marijuana|drug[ -]addict\w*|virgin\w*|erotic|incest|molest\w*|abortion\w*|miscarriage|castrat\w*|retard\w*|idiots?|stupid|moron\w*|hate you|go to hell|drunk\w*|mistress|affair with|pervert\w*|horny|masturbat\w*|allah|islam\w*|muslims?|execut(ed|ion)|slaves?|commit(ted)? suicide|blood(y|ied)? (body|corpse)|shot (him|her|himself|herself|dead)|drown(ed|ing)?|wants? to die|let me die|wish (I|he|she) (was|were) dead|kiss\w*|cute girls?|slender|her (body|legs|waist)|stools?|diarrh\w*|urin\w*)\b/i;
const UNSUITABLE_JAPANESE =
  /(殺|死体|死にた|死なせ|死ね|死んでしま|自殺|強姦|セックス|裸|売春|処女|童貞|馬鹿野郎|くそ|クソ|ちんこ|まんこ|おっぱい|黒人|奴隷)/;

// Sentences that read well but teach the wrong thing about the word they would be chosen for.
const skipped = new Set(SKIPPED);

const folder = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), 'tatoeba-'));
await mkdir(folder, { recursive: true });

const pathOf = (file: string): string => join(folder, file.split('/').at(-1) ?? file);

async function download(file: string): Promise<void> {
  const path = pathOf(file);
  if (existsSync(path)) return;
  const response = await fetch(`${EXPORTS}/${file}`);
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} for ${file}`);
  await pipeline(response.body, createWriteStream(`${path}.part`));
  await rename(`${path}.part`, path);
}

// Each line's fields. The index comes in a tar archive, whose header runs into the file's first line.
async function forEachLine(file: string, use: (fields: string[]) => void): Promise<void> {
  const unpack = file.endsWith('.bz2')
    ? spawn('bzip2', ['-dc', pathOf(file)], { stdio: ['ignore', 'pipe', 'inherit'] })
    : null;
  const closed = unpack ? once(unpack, 'close') : null;
  const input = unpack?.stdout ?? createReadStream(pathOf(file));
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    const text = line.slice(line.lastIndexOf('\0') + 1);
    if (text) use(text.split('\t'));
  }
  if (closed && ((await closed) as [number])[0] !== 0) throw new Error(`Couldn’t read ${file}`);
}

await Promise.all(Object.values(FILES).map(download));

// Who speaks the language as their own, by their own account.
async function nativeSpeakers(file: string): Promise<Set<string>> {
  const names = new Set<string>();
  await forEachLine(file, ([, level, name = '']) => {
    if (level === '5' && name !== '\\N') names.add(name);
  });
  return names;
}

interface Source {
  text: string;
  author: string | null;
}

const authorOf = (name: string | undefined): string | null => (name && name !== '\\N' ? name : null);

const [japaneseNatives, englishNatives] = await Promise.all([
  nativeSpeakers(FILES.japaneseSkills),
  nativeSpeakers(FILES.englishSkills),
]);

const translations = new Map<number, number[]>();
const linked = new Set<number>();
await forEachLine(FILES.links, ([japanese, english]) => {
  const [from, to] = [Number(japanese), Number(english)];
  translations.set(from, [...(translations.get(from) ?? []), to]);
  linked.add(to);
});

const japanese = new Map<number, Source>();
const english = new Map<number, Source>();
const readings = new Map<number, { text: string; checked: boolean }>();
const index = new Map<number, string>();
const reviews = new Map<number, number>();
await Promise.all([
  forEachLine(FILES.japanese, ([id, , text = '', author]) => {
    if (translations.has(Number(id))) japanese.set(Number(id), { text, author: authorOf(author) });
  }),
  forEachLine(FILES.english, ([id, , text = '', author]) => {
    if (linked.has(Number(id))) english.set(Number(id), { text, author: authorOf(author) });
  }),
  forEachLine(FILES.readings, ([id, , script, author, text = '']) => {
    if (script === 'Hrkt') readings.set(Number(id), { text, checked: Boolean(author) });
  }),
  forEachLine(FILES.index, ([id, , line = '']) => void index.set(Number(id), line)),
  // Every member can say whether a sentence is right (1), unsure (0) or wrong (-1). One "wrong" is enough to skip it.
  forEachLine(FILES.reviews, ([, sentence, review]) => {
    const id = Number(sentence);
    if (translations.has(id) || linked.has(id)) reviews.set(id, Math.min(reviews.get(id) ?? 1, Number(review)));
  }),
]);

const trust = (author: string | null, natives: Set<string>): number =>
  author === null ? 0 : natives.has(author) ? 2 : -1;

const goodEnglish = (text: string): boolean =>
  text.length <= MAX_ENGLISH && /^["“]?[A-Z0-9]/.test(text) && /[.!?]["”]?$/.test(text) && !/[()[\]/<>*_]/.test(text);

const candidates: Candidate[] = [];
for (const [id, source] of japanese) {
  const reading = readings.get(id);
  if (skipped.has(source.text) || !reading || (reviews.get(id) ?? 1) < 1 || UNSUITABLE_JAPANESE.test(source.text))
    continue;
  if (
    source.text.length > MAX_JAPANESE ||
    !/^[\p{Script=Han}ぁ-ゖァ-ヺー々〆0-9０-９、。！？!?「」・]+$/u.test(source.text)
  )
    continue;
  if (!/[。！？!?」]$/.test(source.text)) continue;
  const parsed = readTranscription(reading.text);
  if (parsed?.text !== source.text) continue;
  const quality =
    trust(source.author, japaneseNatives) + (reading.checked ? 1 : -1) + (reviews.get(id) === 1 ? 0.5 : 0);
  const tokens = readIndex(index.get(id) ?? '');
  const options = (translations.get(id) ?? [])
    .flatMap(englishId => {
      const translation = english.get(englishId);
      if (!translation || (reviews.get(englishId) ?? 1) < 1) return [];
      if (!goodEnglish(translation.text) || UNSUITABLE.test(translation.text)) return [];
      return [{ englishId, ...translation, score: trust(translation.author, englishNatives) / 2 }];
    })
    .sort((a, b) => b.score - a.score || a.text.length - b.text.length)
    .slice(0, TRANSLATIONS);
  // One unsuitable translation says enough about the sentence.
  if ((translations.get(id) ?? []).some(englishId => UNSUITABLE.test(english.get(englishId)?.text ?? ''))) continue;
  for (const option of options) {
    candidates.push({
      id,
      ...parsed,
      english: option.text,
      englishId: option.englishId,
      tokens,
      quality: quality + option.score,
    });
  }
}
console.log(`${candidates.length} candidates from ${japanese.size} translated sentences`);

const levelOf = (group: string): number => (/^n\d$/.test(group) ? Number(group[1]) : 5);
const targets: Target[] = KANA.filter(isWord)
  .map(item => ({ item, spelling: spellingOf(item), level: levelOf(item.group), meaning: meaningOf(item) }))
  .sort((a, b) => b.level - a.level);

// The words each sentence might use, found by the spellings and readings in it.
const byKey = new Map<string, Target[]>();
const addKey = (key: string | undefined, target: Target) => {
  if (!key) return;
  const list = byKey.get(key) ?? [];
  if (!list.includes(target)) byKey.set(key, [...list, target]);
};
let longest = 0;
for (const target of targets) {
  const { item, spelling } = target;
  const written = spelling?.replace(/(?<=.)する$/, '');
  for (const key of [written, spelling, written?.slice(0, -1), item.kana, toHiragana(item.kana)]) {
    addKey(key, target);
    longest = Math.max(longest, key?.length ?? 0);
  }
}

const levels: Levels = { kanji: new Map(KANJI_DATA.map(([kanji, level]) => [kanji, level])), words: new Map() };
for (const { item, spelling, level } of targets) {
  for (const word of [item.kana, spelling]) if (word && !levels.words.has(word)) levels.words.set(word, level);
}
interface Option {
  candidate: Candidate;
  score: number;
}
const KEEP = 40;
const options = new Map<Target, Option[]>();
for (const candidate of candidates) {
  const located = locate(candidate);
  const maybe = new Set<Target>();
  const look = (key: string | null | undefined) => {
    if (key) byKey.get(key)?.forEach(target => maybe.add(target));
  };
  for (const token of located) {
    look(token.word);
    look(token.surface);
    look(token.reading);
    if (token.at >= 0) look(readingBetween(candidate, token.at, token.at + token.surface.length));
  }
  for (let from = 0; from < candidate.text.length; from++) {
    for (let to = from + 1; to <= Math.min(candidate.text.length, from + longest); to++) {
      look(candidate.text.slice(from, to));
    }
  }
  const stems = englishStems(candidate.english);
  for (const target of maybe) {
    const use = findUse(target, candidate, located);
    if (!use) continue;
    // Unless the index is sure it is this word, the translation has to agree. It never is about a word only known by
    // its kana (はし), one written in kana here (おいて for 於いて), or a single kanji, which other words use too.
    const { item, spelling } = target;
    const sameWord =
      use.sure > 1 &&
      (spelling === undefined ? use.sameEntry && item.kana.length > 2 : use.asWritten && spelling.length > 1);
    if (!sameWord && meaningScore(target.meaning, stems) < 0.5) continue;
    const score = fit(target, candidate, use, levels);
    if (score < minFit(target.level)) continue;
    const list = options.get(target) ?? [];
    list.push({ candidate, score });
    if (list.length > KEEP * 4) list.sort((a, b) => b.score - a.score).splice(KEEP);
    options.set(target, list);
  }
}

const agreement = (target: Target, candidate: Candidate): number =>
  meaningScore(target.meaning, englishStems(candidate.english));

const tooAlike = (a: Candidate, b: Candidate): boolean =>
  a.id === b.id || likeness(a.text, b.text) > 0.5 || likeness(a.english, b.english) > 0.7;

// A sentence already chosen for another word is worth a little more, which keeps the file small.
const REUSE = 0.4;
const chosen = new Map<number, { candidate: Candidate; words: string[] }>();
const missing: Target[] = [];
for (const target of targets) {
  const list = (options.get(target) ?? [])
    .map(({ candidate, score }) => {
      const used = chosen.get(candidate.id);
      return { candidate, score: score + (used?.candidate.englishId === candidate.englishId ? REUSE : 0), used };
    })
    // One translation per sentence, whichever word chose it first.
    .filter(({ candidate, used }) => !used || used.candidate.englishId === candidate.englishId)
    .sort((a, b) => b.score - a.score || a.candidate.id - b.candidate.id);
  const picks: Candidate[] = [];
  const own = OWN_SENTENCES.filter(([, , word]) => word === target.item.id).length;
  for (const { candidate } of list) {
    if (picks.length + own >= wanted(target.level)) break;
    if (picks.some(pick => tooAlike(pick, candidate))) continue;
    // A second sentence for another sense of the word would confuse more than it helps.
    if (picks[0] && agreement(target, picks[0]) >= 0.5 && agreement(target, candidate) < 0.5) continue;
    picks.push(candidate);
  }
  if (!picks.length && !own) missing.push(target);
  for (const pick of picks) {
    const entry = chosen.get(pick.id) ?? { candidate: pick, words: [] };
    entry.words.push(target.item.id);
    chosen.set(pick.id, entry);
  }
}

function quote(text: string): string {
  return text.includes("'") && !text.includes('"') ? `"${text}"` : `'${text.replace(/'/g, "\\'")}'`;
}

const typographic = (text: string): string =>
  text
    .replace(/(^|\s)"/g, '$1“')
    .replace(/"/g, '”')
    .replace(/(^|\s)'/g, '$1‘')
    .replace(/'/g, '’');

const ids = new Set(targets.map(({ item }) => item.id));
for (const [markup, , word] of OWN_SENTENCES) {
  if (!ids.has(word)) throw new Error(`No word card ${word} for ${markup}`);
}

const rows = [...chosen.values()];
await writeFile(
  OUT,
  `// Generated by scripts/fetch-sentences.ts. Do not edit by hand.
// Example sentences for the word cards from Tatoeba (https://tatoeba.org), CC BY 2.0; quotation marks and apostrophes
// changed. The author of each is in vendor/sentences/SOURCES.tsv. The first ones are from scripts/own-sentences.ts.
// [sentence with readings, translation, the ids of the words it is an example of]
export const WORD_SENTENCES: [markup: string, english: string, words: string][] = [
${[
  ...OWN_SENTENCES,
  ...rows.map(({ candidate, words }) => [candidate.markup, typographic(candidate.english), words.join(' ')]),
]
  .map(fields => `  [${fields.map(quote).join(', ')}],`)
  .join('\n')}
];
`,
);
await mkdir(CREDITS, { recursive: true });
await writeFile(
  join(CREDITS, 'SOURCES.tsv'),
  `japanese id\tjapanese author\tenglish id\tenglish author\n${rows
    .map(({ candidate }) =>
      [
        candidate.id,
        japanese.get(candidate.id)?.author ?? '',
        candidate.englishId,
        english.get(candidate.englishId)?.author ?? '',
      ].join('\t'),
    )
    .join('\n')}\n`,
);
if (!process.argv[2]) await rm(folder, { recursive: true, force: true });

console.log(`Wrote ${rows.length} sentences to ${OUT}`);
for (const level of [5, 4, 3, 2, 1]) {
  const all = targets.filter(target => target.level === level);
  const without = missing.filter(target => target.level === level);
  console.log(`N${level}: ${all.length - without.length} of ${all.length} words have a sentence`);
  if (level >= 4) console.log(`  without: ${without.map(({ item }) => `${item.id} (${item.meaning})`).join(', ')}`);
}
