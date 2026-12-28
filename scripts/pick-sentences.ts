// Chooses example sentences for the word cards from Tatoeba's sentences: which ones use a word, and which of those suit
// someone learning it. scripts/fetch-sentences.ts downloads them and writes the result.
import type { KanaItem } from '../src/types.ts';

export interface Token {
  // The dictionary form, its reading when it needs telling apart, and how the sentence writes it.
  word: string;
  reading?: string;
  surface: string;
  // Marked in Tatoeba's index as a good, checked example of this word.
  checked: boolean;
}

export interface Candidate {
  id: number;
  text: string;
  english: string;
  englishId: number;
  // The reading of the text from each character on; undefined inside a run that shares one reading.
  readings: (string | undefined)[];
  markup: string;
  tokens: Token[];
  // How far to trust it, whatever the word: native authors, readings and translations checked by people.
  quality: number;
}

export const toHiragana = (text: string): string =>
  text.replace(/[ァ-ヶ]/g, char => String.fromCharCode(char.charCodeAt(0) - 0x60));

const HAN = /\p{Script=Han}/u;
const KANJI_RUN = /[\p{Script=Han}々〆ヶ]/u;

// Tatoeba writes readings as [漢字|かん|じ], one part for each kanji. Null when kanji are left without one.
export function readTranscription(transcription: string): Pick<Candidate, 'text' | 'markup' | 'readings'> | null {
  let text = '';
  let markup = '';
  const readings: (string | undefined)[] = [];
  const pattern = /\[([^|\]]+)\|([^\]]+)\]|([^[\]])/gu;
  let end = 0;
  for (const match of transcription.matchAll(pattern)) {
    if (match.index !== end) return null;
    end = match.index + match[0].length;
    const [, written, reading, plain] = match;
    if (written !== undefined && reading !== undefined) {
      const parts = reading.split('|');
      const whole = parts.join('');
      if (!/^[ぁ-ゖァ-ヺー]+$/.test(whole)) return null;
      markup += `{${written}|${whole}}`;
      const each = parts.length === written.length && parts.every(Boolean);
      for (let i = 0; i < written.length; i++) readings.push(each ? parts[i] : i ? undefined : whole);
      text += written;
    } else if (plain !== undefined) {
      if (KANJI_RUN.test(plain) && plain !== 'ヶ') return null;
      for (let i = 0; i < plain.length; i++) readings.push(plain[i]);
      text += plain;
      markup += plain;
    }
  }
  return end === transcription.length ? { text, markup, readings } : null;
}

// Tatoeba's index lists a sentence's words as 直ぐに{すぐに} 戻る(もどる)[01]{戻ります}~.
export function readIndex(line: string): Token[] {
  return line
    .split(' ')
    .filter(Boolean)
    .flatMap(part => {
      const match = /^([^([{~|]+)(?:\|\d+)?(?:\(([^)]*)\))?(?:\[\d+\])?(?:\{([^}]*)\})?(~)?$/.exec(part);
      if (!match) return [];
      const [, word = '', reading, surface, checked] = match;
      return [
        {
          word,
          ...(reading && !reading.startsWith('#') ? { reading } : {}),
          surface: surface ?? word,
          checked: checked !== undefined,
        },
      ];
    });
}

// How a stretch of the text is read, or null when it starts or ends inside a run that shares one reading.
export function readingBetween(candidate: Pick<Candidate, 'readings'>, from: number, to: number): string | null {
  if (candidate.readings[from] === undefined) return null;
  if (to < candidate.readings.length && candidate.readings[to] === undefined) return null;
  return toHiragana(
    candidate.readings
      .slice(from, to)
      .map(reading => reading ?? '')
      .join(''),
  );
}

const STOP = new Set(
  (
    'a an the to be is are am was were been being do does did of in on at for with by from up out off over into and or ' +
    'not no it its this that these those one ones someone something somebody etc e.g i.e eg ie e g i ones his her my ' +
    'your their our he she they we you i me him them us have has had get got make made as so than more very go'
  ).split(' '),
);

const IRREGULAR = new Map(
  (
    'went go,gone go,ate eat,eaten eat,drank drink,drunk drink,saw see,seen see,wrote write,written write,came come,' +
    'took take,taken take,gave give,given give,bought buy,sold sell,told tell,said say,knew know,known know,' +
    'thought think,brought bring,taught teach,caught catch,ran run,sat sit,stood stand,slept sleep,left leave,' +
    'lost lose,found find,felt feel,kept keep,held hold,met meet,paid pay,sent send,spent spend,built build,' +
    'broke break,broken break,fell fall,fallen fall,grew grow,grown grow,threw throw,thrown throw,flew fly,flown fly,' +
    'drew draw,drawn draw,drove drive,driven drive,rode ride,ridden ride,rose rise,risen rise,sang sing,sung sing,' +
    'swam swim,swum swim,wore wear,worn wear,won win,woke wake,woken wake,forgot forget,forgotten forget,' +
    'chose choose,chosen choose,spoke speak,spoken speak,stole steal,stolen steal,hid hide,hidden hide,bit bite,' +
    'bitten bite,shook shake,shaken shake,began begin,begun begin,became become,understood understand,lent lend,' +
    'meant mean,heard hear,led lead,laid lay,lay lie,lied lie,lying lie,dying die,shot shoot,shone shine,sank sink,' +
    'sunk sink,stuck stick,struck strike,swept sweep,tore tear,torn tear,wound wind,hung hang,dug dig,fought fight,' +
    'sought seek,burnt burn,learnt learn,dealt deal,bent bend,bore bear,born bear,blew blow,blown blow,froze freeze,' +
    'frozen freeze,better good,best good,worse bad,worst bad,children child,men man,women woman,people person,' +
    'feet foot,teeth tooth,mice mouse,wives wife,knives knife,lives life,leaves leaf,thieves thief,shelves shelf'
  )
    .split(',')
    .map(pair => pair.split(' ') as [string, string]),
);

// British and American spellings, and words the lists and the translations use for the same thing.
const SAME = new Map(
  (
    'colour color,favourite favorite,honour honor,neighbour neighbor,behaviour behavior,labour labor,centre center,' +
    'theatre theater,metre meter,litre liter,grey gray,travelling travel,mum mother,mom mother,mummy mother,' +
    'dad father,daddy father,film movie,flat apartment,lift elevator,autumn fall,football soccer,tv television,' +
    'telephone phone,bike bicycle,photograph photo,picture photo,large big,shop store,begin start,commence start,' +
    'finish end,rubbish garbage,trash garbage,holiday vacation,clever smart,wise smart,intelligent smart,ill sick,' +
    'talk speak,automobile car,infant baby,physician doctor,hard difficult,shut close,refrigerator fridge,' +
    'aeroplane airplane,plane airplane,uk england,british england,kid child,cookie biscuit,maths math,' +
    'practise practice,licence license,defence defense,programme program,police policeman,quick fast,rapid fast'
  )
    .split(',')
    .map(pair => pair.split(' ') as [string, string]),
);

export function stem(word: string): string {
  let base = IRREGULAR.get(word) ?? word;
  if (base === word) {
    if (base.length > 4 && base.endsWith('ies')) base = `${base.slice(0, -3)}y`;
    else if (base.length > 4 && base.endsWith('ied')) base = `${base.slice(0, -3)}y`;
    else if (base.length > 3 && /[^su]s$/.test(base)) base = base.slice(0, -1);
    if (base.length > 5 && base.endsWith('ing')) base = base.slice(0, -3);
    else if (base.length > 4 && base.endsWith('ed')) base = base.slice(0, -2);
    else if (base.length > 5 && base.endsWith('ly')) base = base.slice(0, -2);
    if (/([bdgklmnprt])\1$/.test(base) && base !== word) base = base.slice(0, -1);
  }
  base = SAME.get(base) ?? SAME.get(word) ?? base;
  // Dropping a final e brings "using" and "use" together, and a final y "happily" and "happy".
  return base.length > 3 ? base.replace(/(e|y|i)$/, '') : base;
}

const words = (english: string): string[] =>
  english
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/[’']\w*/g, '')
    .split(/[^a-z]+/)
    .filter(Boolean);

export interface Meaning {
  // One entry for each meaning: the stems it needs.
  parts: string[][];
}

export function meaningOf(item: Pick<KanaItem, 'meaning' | 'meanings'>): Meaning {
  const parts = (item.meanings ?? [item.meaning ?? ''])
    .flatMap(meaning => meaning.split(/[/;]/))
    .map(meaning => {
      const all = words(meaning);
      const content = all.filter(word => !STOP.has(word));
      return (content.length ? content : all.filter(word => word.length > 1 && word !== 'to')).map(stem);
    });
  return { parts: parts.filter(part => part.length > 0) };
}

// The first letters stand for a word's relatives: "absorption" and "absorbs", "hospitalization" and "hospitalized".
const FAMILY = 5;
const family = (word: string): string => (word.length >= FAMILY ? `${word.slice(0, FAMILY)}~` : word);

// Whether the translation uses one of the word's meanings: 1 for a whole one, less for part of a longer one.
export function meaningScore(meaning: Meaning, english: Set<string>): number {
  let best = 0;
  for (const part of meaning.parts) {
    const found = part.filter(word => english.has(word) || english.has(family(word))).length;
    best = Math.max(best, found / part.length);
  }
  return best;
}

export const englishStems = (english: string): Set<string> =>
  new Set(words(english).flatMap(word => [stem(word), family(stem(word))]));

export interface Target {
  item: KanaItem;
  // How the word is written in kanji, if the app knows.
  spelling: string | undefined;
  // 5 for N5 down to 1 for N1; the starter words count as N5.
  level: number;
  meaning: Meaning;
}

const SURU = /する$/;
const isKana = (char: string | undefined, pattern: RegExp): boolean => char !== undefined && pattern.test(char);

// A place the word is written, not as part of a longer word: 大学 isn't in 大学生, nor ペン in ペンキ.
function placesOf(text: string, written: string): number[] {
  const places: number[] = [];
  const first = written[0] ?? '';
  const last = written.at(-1) ?? '';
  for (let at = text.indexOf(written); at >= 0; at = text.indexOf(written, at + 1)) {
    const before = text[at - 1];
    const after = text[at + written.length];
    const joinedBefore =
      (KANJI_RUN.test(first) && isKana(before, /[\p{Script=Han}々〆っ]/u)) ||
      (/[ァ-ヺー]/.test(first) && isKana(before, /[ァ-ヺー]/));
    const joinedAfter =
      (KANJI_RUN.test(last) && isKana(after, KANJI_RUN)) || (/[ァ-ヺー]/.test(last) && isKana(after, /[ァ-ヺー]/));
    if (!joinedBefore && !joinedAfter) places.push(at);
  }
  return places;
}

export interface Use {
  // How sure it is that the sentence uses this very word: 3 for the index's checked examples, 2 for the index, 1 for a
  // match in the text alone.
  sure: 1 | 2 | 3;
  // Whether the sentence writes it as the card does.
  asWritten: boolean;
  // Whether the index lists the word in kana, as the card does. かける filed under 掛ける could be any of its senses.
  sameEntry: boolean;
}

// What can follow the stem of a verb or adjective, by its last kana: 白い gives 白く and 白かった but not 白だ. Potential
// forms are left out, as 続け is more often 続ける than 続く.
const godan = (u: string, a: string, i: string, o: string, te: string): RegExp =>
  new RegExp(`^(${u}|${a}(な|れ|ず)|${i}(ま|た|そ|に|な|や|$)|${o}う|${te})`);
const AFTER_STEM: Record<string, RegExp> = {
  う: godan('う', 'わ', 'い', 'お', 'っ[たてち]'),
  く: godan('く', 'か', 'き', 'こ', '[いっ][たてち]'),
  ぐ: godan('ぐ', 'が', 'ぎ', 'ご', 'い[だでじ]'),
  す: godan('す', 'さ', 'し', 'そ', 'し[たてち]'),
  つ: godan('つ', 'た', 'ち', 'と', 'っ[たてち]'),
  ぬ: godan('ぬ', 'な', 'に', 'の', 'ん[だでじ]'),
  ぶ: godan('ぶ', 'ば', 'び', 'ぼ', 'ん[だでじ]'),
  む: godan('む', 'ま', 'み', 'も', 'ん[だでじ]'),
  る: godan('る', 'ら', 'り', 'ろ', 'っ[たてち]'),
  い: /^(い|く|かっ|けれ|さ|そう)/,
};
const AFTER_ICHIDAN = /^(る|た|て|な|ま|よう|られ|ろ|ず|そう|ちゃ|すぎ)/;
// 歩き回る and 引き受ける are words of their own, not 回る and 受ける.
const COMPOUND = /\p{Script=Han}[いきぎしちびみりえけげせべめれ]$/u;

// Where each of the index's words is in the text.
export function locate(candidate: Candidate): (Token & { at: number })[] {
  let from = 0;
  return candidate.tokens.map(token => {
    const at = candidate.text.indexOf(token.surface, from);
    if (at >= 0) from = at + token.surface.length;
    return { ...token, at };
  });
}

export function findUse(target: Target, candidate: Candidate, located: (Token & { at: number })[]): Use | null {
  const { item, spelling } = target;
  const kana = toHiragana(item.kana);
  const suru = SURU.test(item.kana) && item.kana !== 'する';
  const base = suru ? kana.slice(0, -2) : kana;
  const written = suru ? spelling?.replace(SURU, '') : spelling;
  const found: Use[] = [];

  for (const token of located) {
    if (token.at < 0) continue;
    const { at, surface } = token;
    const read = readingBetween(candidate, at, at + surface.length);
    if (read === null) continue;
    const named =
      token.word === (written ?? item.kana) ||
      token.word === spelling ||
      (!spelling && (surface === item.kana || token.reading === item.kana || read === kana));
    if (!named) continue;
    if (token.reading !== undefined && toHiragana(token.reading) !== base && toHiragana(token.reading) !== kana)
      continue;
    // Both the reading and the inflected form have to start as the word does, apart from くる: 来た is きた.
    const lead = base.length > 1 && read !== base ? base.slice(0, -1) : base;
    const irregular = spelling === '来る' || kana === 'くる' || kana === 'する' || kana === 'いい';
    if (!irregular && !read.startsWith(lead)) continue;
    if (suru && !/^([しすさせ]|でき)/.test(candidate.text.slice(at + surface.length)) && !SURU.test(token.word)) {
      const inside = surface.slice(written?.length ?? base.length);
      if (!/^[しすさせ]/.test(inside)) continue;
    }
    const kanjiLead = written ? (/^[^ぁ-ゖ]+/.exec(written)?.[0] ?? written) : '';
    found.push({
      sure: token.checked ? 3 : 2,
      asWritten: written ? surface.startsWith(kanjiLead) : surface.startsWith(item.kana.slice(0, -1)),
      sameEntry: token.word === item.kana,
    });
  }
  if (found.length)
    return found.sort((a, b) => b.sure - a.sure || Number(b.asWritten) - Number(a.asWritten))[0] ?? null;

  // Newer sentences aren't in the index. The spelling and its reading together are enough to be sure of a word in
  // kanji; hiragana could be part of anything, so it isn't tried.
  const inText = written ?? (item.script === 'katakana' ? item.kana : undefined);
  if (inText === undefined) return null;
  for (const at of placesOf(candidate.text, inText)) {
    // 青い isn't 青.
    if (inText.length === 1 && /^(い|く|か[っろ]|さ)/.test(candidate.text.slice(at + 1))) continue;
    // 読み isn't the first half of 読み続ける.
    if (/\p{Script=Han}.*[ぁ-ゖ]$/u.test(inText) && HAN.test(candidate.text[at + inText.length] ?? '')) continue;
    if (readingBetween(candidate, at, at + inText.length) !== base) continue;
    if (suru && !/^[しすさせ]/.test(candidate.text.slice(at + inText.length))) continue;
    return { sure: 1, asWritten: true, sameEntry: false };
  }
  const last = written?.at(-1) ?? '';
  const after = AFTER_STEM[last];
  if (!suru && written && after && HAN.test(written)) {
    const root = written.slice(0, -1);
    const ichidan = last === 'る' && /[いきぎしじちにびみりえけげせぜてでねべめれ]$/.test(base.slice(0, -1));
    for (const at of placesOf(candidate.text, root)) {
      const rest = candidate.text.slice(at + root.length);
      if (!after.test(rest) && !(ichidan && AFTER_ICHIDAN.test(rest))) continue;
      if (last !== 'い' && COMPOUND.test(candidate.text.slice(0, at))) continue;
      if (readingBetween(candidate, at, at + root.length) !== base.slice(0, -1)) continue;
      return { sure: 1, asWritten: true, sameEntry: false };
    }
  }
  return null;
}

// Speech a beginner shouldn't pick up: rough endings, and rough words for I and you.
const ROUGH = /(ぞ|ぜ|んだい|だろが|やがる|おくれ|じゃねえ|ねえよ|ろよ)[。！!]|お前|おまえ|てめ|俺|おれ|[てで]んの/;

// The JLPT levels of the kanji and words, 5 for N5 to 1 for N1. Anything in neither list is harder still.
export interface Levels {
  kanji: Map<string, number>;
  words: Map<string, number>;
}

// How well a sentence suits someone learning the word.
export function fit(target: Target, candidate: Candidate, use: Use, levels: Levels): number {
  const { level } = target;
  let score = candidate.quality + use.sure + (use.asWritten ? 2 : 0);
  score += 5 * meaningScore(target.meaning, englishStems(candidate.english));
  // Long enough to say something, and short enough to read at a glance; harder words can have more around them.
  const length = Array.from(candidate.text.replace(/[。、！？「」]/g, '')).length;
  const ideal = level >= 4 ? 11 : 15;
  score -= length < 6 ? 6 - length + 1 : 0;
  score -= Math.max(0, length - ideal) * 0.35;
  const own = new Set(Array.from(target.spelling ?? ''));
  for (const char of new Set(Array.from(candidate.text))) {
    if (!HAN.test(char) || own.has(char)) continue;
    const kanjiLevel = levels.kanji.get(char) ?? 0;
    if (kanjiLevel < level) score -= 0.5 * (level - kanjiLevel);
  }
  for (const { word } of candidate.tokens) {
    if (word === target.spelling || word === target.item.kana || !/[\p{Script=Han}ァ-ヺ]/u.test(word)) continue;
    const wordLevel = levels.words.get(word) ?? 0;
    if (wordLevel < level) score -= 0.25 * (level - wordLevel);
  }
  if (ROUGH.test(candidate.text)) score -= level >= 4 ? 4 : 1.5;
  if (level >= 4 && /\b(died|dies|dead|death|dying)\b/i.test(candidate.english)) score -= 1.5;
  if (/\.\.|[—;]/.test(candidate.english)) score -= 1;
  return score;
}

// Pairs of letters two sentences share, from 0 to 1, so a word's sentences aren't two versions of the same one.
export function likeness(a: string, b: string): number {
  const pairs = (text: string) => new Set(Array.from(text).map((char, i, all) => char + (all[i + 1] ?? '')));
  const first = pairs(a);
  const second = pairs(b);
  const shared = [...first].filter(pair => second.has(pair)).length;
  return shared / Math.min(first.size, second.size);
}
