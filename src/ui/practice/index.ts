import { answerOf } from '../../choices.ts';
import { formatWait } from '../../format.ts';
import { writingAnswer } from '../../handwriting.ts';
import { hasHiddenReading, isKanji, isWord, normalizeAnswer, statKey } from '../../kana.ts';
import { milestonesOf } from '../../milestones.ts';
import {
  ADVANCE_DELAY,
  clearMissed,
  type AnswerResult,
  canForgiveTypo,
  chooseNext,
  effectiveMode,
  endDrill,
  feedbackNote,
  finishIntro,
  finishNow,
  forgiveTypo,
  justReachedGoal,
  learningBatch,
  learnMore,
  reviewMore,
  ALL_SUSPENDED_MESSAGE,
  markUntimed,
  practiseExtra,
  revealCard,
  showCard,
  startDrill,
  submitAnswer,
  undoAnswer,
} from '../../session.ts';
import { formatClock } from '../../mock-test.ts';
import { isLeech } from '../../schedule.ts';
import { isSuspended, rowsSummary, updateSettings } from '../../state.ts';
import { suggestions } from '../../suggestions.ts';
import type { AppStores } from '../../store.ts';
import type { Card, KanaItem, Session } from '../../types.ts';
import { codePoints } from '../../util.ts';
import { bindCardActions, bindInfoLinks, type KanaDialog } from '../dialog.ts';
import { $, onDelegate } from '../dom.ts';
import { clozePromptMarkup } from '../grammar.ts';
import { html, setHtml } from '../html.ts';
import { renderInfo } from '../info.ts';
import { DIRECTION_LABEL, KIND_BADGE, SCRIPT_LABEL } from '../labels.ts';
import { canSay, canSayInJapanese, hasJapaneseVoice, hush, onVoicesChanged, say } from '../speech.ts';
import { mountStrokeOrder } from '../strokes.ts';
import { mountWritingPad } from '../writing.ts';
import {
  choiceButtons,
  introMarkup,
  placeholderFor,
  promptLabel,
  promptMarkup,
  resultMessage,
  typesKana,
  meaningPromptMarkup,
  writePromptMarkup,
} from './card.ts';
import { kanaPad } from './kana-pad.ts';
import { doneScreen, missedItems, sessionBar } from './summary.ts';

export interface Practice {
  next(): void;
  focus(): void;
  drill(label: string, items: KanaItem[]): void;
}

const COMPOSITION_GRACE_MS = 80;
// The next card waits for the sound of this one to finish, but no longer than this: some voices never say they have.
const LONGEST_SOUND_MS = 5000;

const wait = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

function practiceElements() {
  return {
    card: $('#card'),
    script: $('#card-script'),
    badge: $('#card-badge'),
    prompt: $('#kana'),
    reading: $('#reading-btn', HTMLButtonElement),
    intro: $('#card-intro'),
    learn: $('#learn-btn', HTMLButtonElement),
    done: $('#done'),
    form: $('#answer-form', HTMLFormElement),
    input: $('#answer-input', HTMLInputElement),
    check: $('#check-btn', HTMLButtonElement),
    padToggle: $('#pad-toggle', HTMLButtonElement),
    pad: $('#kana-pad'),
    choices: $('#choices'),
    writePad: $('#write-pad'),
    feedback: $('#feedback'),
    skip: $('#skip-btn', HTMLButtonElement),
    typo: $('#typo-btn', HTMLButtonElement),
    undo: $('#undo-btn', HTMLButtonElement),
    nextButton: $('#next-btn', HTMLButtonElement),
    speak: $('#speak-btn', HTMLButtonElement),
    info: $('#info', HTMLDetailsElement),
    infoHint: $('#info-hint'),
    infoBody: $('#info-body'),
    session: $('#session'),
    drillExit: $('#drill-exit', HTMLButtonElement),
    context: $('#session-context'),
  };
}

// Where an empty session can send the learner: to the rows on the home screen or to the suspended cards.
export type PracticeExit = 'rows' | 'mistakes';

export function createPractice(
  { data, session }: AppStores,
  isActive: () => boolean,
  dialog: KanaDialog,
  leave: (to: PracticeExit) => void,
): Practice {
  const els = practiceElements();
  let advanceTimer: number | undefined;
  // Counts the cards shown and answers given, so waiting for a sound doesn't move on from a later card.
  let turn = 0;
  let breakTimer: number | undefined;
  let composing = false;
  let compositionEndedAt = -Infinity;

  const settings = () => data.get().settings;
  const modeOf = (card: Card) => effectiveMode(settings(), card.direction);

  function cancelAdvance(): void {
    turn++;
    window.clearTimeout(advanceTimer);
  }

  // Moves on after a moment to read the result, once the card has been said.
  function advanceAfter(delay: number, said: Promise<void>): void {
    const asked = turn;
    advanceTimer = window.setTimeout(() => {
      void Promise.race([said, wait(LONGEST_SOUND_MS)]).then(() => {
        if (asked === turn) next();
      });
    }, delay);
  }

  function resetCard(): void {
    cancelAdvance();
    window.clearInterval(breakTimer);
    els.card.classList.remove('is-correct', 'is-wrong', 'is-empty');
    els.script.textContent = '';
    els.badge.hidden = true;
    const parts = [
      els.prompt,
      els.reading,
      els.intro,
      els.done,
      els.form,
      els.pad,
      els.choices,
      els.writePad,
      els.skip,
      els.typo,
    ];
    [...parts, els.undo, els.nextButton, els.learn, els.speak, els.info].forEach(el => {
      el.hidden = true;
    });
    els.feedback.className = 'feedback';
    setHtml(els.feedback, html`&nbsp;`);
  }

  function renderEmpty(message: string): void {
    resetCard();
    els.card.classList.add('is-empty');
    const { drill: drilling } = session.get();
    setHtml(
      els.feedback,
      html`${message}
        <div class="empty-actions">
          ${
            drilling
              ? html`<button type="button" class="primary" data-leave="drill">Back to normal practice</button>`
              : html`<button type="button" class="primary" data-leave="rows">Choose rows</button>`
          }
          ${
            message === ALL_SUSPENDED_MESSAGE &&
            html`<button type="button" class="ghost" data-leave="mistakes">Open Mistakes</button>`
          }
        </div>`,
    );
  }

  function sizePrompt(text: string, isRomaji: boolean, listening: boolean, sentence = false): void {
    const length = codePoints(text).length;
    els.prompt.lang = isRomaji ? 'en' : 'ja';
    els.prompt.classList.toggle('is-romaji', isRomaji);
    els.prompt.classList.toggle('is-listen', listening);
    els.prompt.classList.toggle('is-sentence', sentence);
    els.prompt.classList.toggle('is-combo', !isRomaji && !sentence && length === 2);
    els.prompt.classList.toggle('is-word', !isRomaji && !sentence && length > 2);
    els.prompt.classList.remove('enter');
    els.prompt.getBoundingClientRect();
    els.prompt.classList.add('enter');
  }

  function renderPrompt(card: Card): void {
    const { direction } = card;
    const listening = direction === 'listen';
    const writing = direction === 'write';
    const writingKanji = writing && isKanji(card.item);
    const isRomaji = direction === 'recall' || writing;
    // A word is recalled from its meaning rather than its romaji.
    const fromMeaning = direction === 'recall' && isWord(card.item);
    const prompt = listening
      ? '♪'
      : fromMeaning
        ? (card.item.meaning ?? '')
        : isRomaji
          ? card.item.romaji
          : card.item.kana;
    const withKanji = !listening && !isRomaji && hasHiddenReading(card.item);
    const filling = direction === 'cloze';
    els.prompt.hidden = false;
    if (filling) setHtml(els.prompt, clozePromptMarkup(card.item, data.get().stats));
    else if (fromMeaning) setHtml(els.prompt, meaningPromptMarkup(card.item));
    else if (writingKanji) setHtml(els.prompt, writePromptMarkup(card.item));
    else if (withKanji) setHtml(els.prompt, promptMarkup(card.item, card.revealed));
    else els.prompt.textContent = prompt;
    els.prompt.classList.toggle('has-kanji', withKanji || writingKanji);
    sizePrompt(prompt, isRomaji, listening, filling);
    els.prompt.classList.toggle('is-meaning', fromMeaning);

    const label = promptLabel(card.item, direction, modeOf(card));
    els.script.textContent = settings().direction === 'mixed' ? `${DIRECTION_LABEL[direction]} · ${label}` : label;
    // In Read the reading is the answer, so asking for it is a peek; in Meaning it only helps.
    els.reading.hidden = !withKanji || card.revealed;
    els.reading.textContent = direction === 'read' ? 'Show reading · counts as a peek' : 'Show reading';
    els.badge.hidden = false;
    els.badge.textContent = KIND_BADGE[card.kind];
    els.badge.className = `badge badge-${card.kind}`;
    els.badge.title = card.kind === 'ahead' ? 'Nothing is due right now, so this is extra practice.' : '';
    if (listening) {
      els.speak.hidden = false;
      if (isActive()) void say(card.item);
    }
  }

  // A character met for the first time is shown with its reading, stroke order and example before it is tested.
  function renderIntro(card: Card): void {
    const { item } = card;
    els.prompt.hidden = false;
    setHtml(els.prompt, item.cloze ? clozePromptMarkup(item, data.get().stats, true) : promptMarkup(item, true));
    els.prompt.classList.toggle('has-kanji', hasHiddenReading(item));
    sizePrompt(item.kana, false, false, Boolean(item.cloze));
    els.prompt.classList.remove('is-meaning');
    const kind = item.cloze ? 'Grammar point' : isKanji(item) ? 'Kanji' : SCRIPT_LABEL[item.script];
    els.script.textContent = `${kind} · have a look first`;
    els.badge.hidden = false;
    els.badge.textContent = KIND_BADGE.new;
    els.badge.className = 'badge badge-new';
    els.intro.hidden = false;
    setHtml(els.intro, introMarkup(item));
    els.learn.hidden = false;
    els.speak.hidden = !canSay(item);
    els.info.hidden = false;
    els.info.open = true;
    els.infoHint.hidden = true;
    setHtml(els.infoBody, renderInfo(item, data.get(), Date.now(), { intro: true }));
    void mountStrokeOrder(els.infoBody.querySelector<HTMLElement>('.stroke-order'));
    if (isActive()) {
      if (canSay(item)) void say(item);
      els.learn.focus();
    }
  }

  function learn(): void {
    const learned = finishIntro(data.get(), session.get(), Date.now());
    if (!learned) return;
    session.update(() => learned.session);
    data.update(() => learned.state);
    next();
  }

  function renderPad(card: Card): void {
    const kanaTyping = typesKana(card.direction);
    const showPad = kanaTyping && settings().kanaPad;
    els.padToggle.hidden = !kanaTyping;
    els.padToggle.setAttribute('aria-pressed', String(showPad));
    els.pad.hidden = !showPad;
    if (showPad) setHtml(els.pad, kanaPad(card.item.script === 'katakana' ? 'katakana' : 'hiragana'));
    els.input.inputMode = showPad ? 'none' : kanaTyping ? 'text' : 'latin';
  }

  function renderAnswerArea(card: Card): void {
    const { direction } = card;
    const typing = modeOf(card) === 'type';
    els.skip.hidden = false;
    if (direction === 'write') {
      els.writePad.hidden = false;
      mountWritingPad(els.writePad, card.item.kana, {
        quiz: true,
        onDone: (mistakes, strokes) => submit(writingAnswer(mistakes, strokes)),
        // Without its strokes the card can't be answered, which isn't the same as not knowing it: it can be passed over.
        onAvailable: available => {
          if (session.get().card?.item !== card.item) return;
          els.skip.hidden = !available;
          els.nextButton.hidden = available;
        },
      });
      return;
    }
    els.form.hidden = !typing;
    els.choices.hidden = typing;
    if (typing) {
      els.input.value = '';
      els.input.lang = typesKana(direction) ? 'ja' : 'en';
      els.input.placeholder = placeholderFor(card.item, direction);
      els.check.hidden = false;
      renderPad(card);
      if (isActive()) els.input.focus();
    } else {
      const kanaOptions = direction !== 'read' && direction !== 'meaning';
      els.choices.classList.toggle('kana-choices', kanaOptions);
      setHtml(els.choices, choiceButtons(card.choices, kanaOptions));
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    }
  }

  function renderInfoPanel(card: Card): void {
    els.info.hidden = false;
    els.info.open = false;
    els.infoHint.hidden = false;
    const penalty = card.kind !== 'new';
    els.infoHint.classList.toggle('is-penalty', penalty);
    els.infoHint.textContent = penalty
      ? '· peeking counts as a miss: it moves back two steps'
      : '· new, open this to learn it';
    setHtml(els.infoBody, renderInfo(card.item, data.get()));
  }

  function renderCard(card: Card): void {
    resetCard();
    if (card.intro && !card.answered) {
      renderIntro(card);
      return;
    }
    renderPrompt(card);
    renderAnswerArea(card);
    renderInfoPanel(card);
  }

  function renderResult(
    card: Card,
    result: AnswerResult,
    given: string | null,
    goalReached: boolean,
    milestones: string[],
  ): void {
    const state = data.get();
    const { direction } = card;
    const due = state.stats[statKey(card.item, direction)]?.due ?? Date.now();
    const note = feedbackNote({ ...result, nextReview: formatWait(due - Date.now()) });

    els.card.classList.remove('is-correct', 'is-wrong');
    els.card.classList.add(result.isCorrect ? 'is-correct' : 'is-wrong');
    els.feedback.className = `feedback ${result.isCorrect ? 'good' : 'bad'}`;
    setHtml(
      els.feedback,
      html`${resultMessage(card.item, direction, result.isCorrect, given)}
        <div class="feedback-note">${note}</div>
        ${goalReached && html`<div class="goal-note">Session goal reached: ${state.settings.goal} cards. Nice work!</div>`}
        ${milestones.map(milestone => html`<div class="goal-note milestone">${milestone}</div>`)}
        ${
          result.outcome === 'wrong' &&
          isLeech(state.stats[statKey(card.item, direction)]) &&
          html`<div class="leech-note">
            You keep missing this one. Open the details below for a closer look, or rest it for now.
            <button type="button" class="ghost small" data-suspend="${card.item.id}">Suspend</button>
          </div>`
        }`,
    );

    const answer = answerOf(card.item, direction);
    els.choices.querySelectorAll<HTMLButtonElement>('.choice').forEach(button => {
      button.disabled = true;
      if (button.dataset.value === answer) button.classList.add('correct');
      else if (button.dataset.value === given) button.classList.add('wrong');
    });

    els.check.hidden = true;
    els.pad.hidden = true;
    els.skip.hidden = true;
    els.reading.hidden = true;
    els.typo.hidden = !canForgiveTypo(state, session.get());
    els.undo.hidden = !session.get().undo;
    els.nextButton.hidden = false;
    els.speak.hidden = !canSay(card.item);
    els.infoHint.hidden = true;
    setHtml(els.infoBody, renderInfo(card.item, state));
    if (els.info.open) void mountStrokeOrder(els.infoBody.querySelector<HTMLElement>('.stroke-order'));
  }

  // An answer changes the session and then the progress, and the next card changes the session again, but the bar only
  // needs drawing once, when all of that is done. It is still drawn before the page is shown.
  let chromeAsked = false;
  function renderChrome(): void {
    if (chromeAsked) return;
    chromeAsked = true;
    queueMicrotask(() => {
      chromeAsked = false;
      drawChrome();
    });
  }

  function drawChrome(): void {
    const { drill } = session.get();
    els.drillExit.hidden = !drill;
    els.context.textContent = drill
      ? `Drill · ${drill.label}`
      : `${DIRECTION_LABEL[settings().direction]} · ${rowsSummary(data.get())}`;
    setHtml(els.session, sessionBar(data.get(), session.get(), Date.now()));
  }

  // What there is to do once nothing is left to show. While cards are on their way back it counts down to them.
  function renderDone(): void {
    window.clearInterval(breakTimer);
    const now = Date.now();
    const voice = hasJapaneseVoice();
    const batch = learningBatch(data.get(), now, voice);
    els.done.hidden = false;
    setHtml(els.done, doneScreen(data.get(), session.get(), now, voice));
    if (!batch) return;
    breakTimer = window.setInterval(() => {
      const left = batch.readyAt - Date.now();
      if (left <= 0) renderDone();
      else $('#break-clock').textContent = formatClock(left / 1000);
    }, 1000);
  }

  function next(): void {
    hush();
    resetCard();
    const step = chooseNext(data.get(), session.get(), { now: Date.now(), voice: hasJapaneseVoice() });
    session.update(s => showCard(s, step, performance.now(), document.hidden));
    const { card } = session.get();
    if (card) {
      renderCard(card);
    } else if (step.status === 'done') {
      renderDone();
    } else if (step.status === 'empty') {
      renderEmpty(step.message);
    }
    renderChrome();
  }

  function apply(result: AnswerResult | null, before: Session): void {
    const card = result?.session.card;
    if (!result || !card) return;
    cancelAdvance();
    const milestones = milestonesOf(data.get().stats, result.state.stats, card.item, card.direction, settings().script);
    session.update(() => result.session);
    data.update(() => result.state);
    renderResult(card, result, card.given, justReachedGoal(settings(), before, result.session), milestones);
    // A listening card has just been heard, so it is only said again after a miss.
    const heard = card.direction === 'listen' && result.isCorrect;
    const says = settings().autoplay && !heard && isActive() && canSayInJapanese(card.item);
    const said = says ? say(card.item) : Promise.resolve();
    const delay = ADVANCE_DELAY[result.outcome];
    if (delay !== undefined && !milestones.length) advanceAfter(delay, said);
  }

  function submit(given: string | null): void {
    const before = session.get();
    apply(submitAnswer(data.get(), before, given, { now: Date.now(), clock: performance.now() }), before);
  }

  function submitTyped(): void {
    const { card } = session.get();
    if (!card) return;
    if (card.answered) {
      next();
      return;
    }
    if (composing || performance.now() - compositionEndedAt < COMPOSITION_GRACE_MS) return;
    const given = card.direction === 'meaning' ? els.input.value.trim() : normalizeAnswer(els.input.value);
    if (given) submit(given);
    else els.input.focus();
  }

  els.form.addEventListener('submit', event => {
    event.preventDefault();
    submitTyped();
  });
  els.input.addEventListener('compositionstart', () => {
    composing = true;
  });
  els.input.addEventListener('compositionend', () => {
    composing = false;
    compositionEndedAt = performance.now();
  });

  els.padToggle.addEventListener('click', () => {
    data.update(state => updateSettings(state, { kanaPad: !state.settings.kanaPad }));
    const { card } = session.get();
    if (card && !card.answered) renderPad(card);
  });

  els.pad.addEventListener('click', event => {
    const key = (event.target as Element).closest<HTMLElement>('[data-key], [data-pad]');
    if (!key) return;
    if (key.dataset.key) els.input.value += key.dataset.key;
    else if (key.dataset.pad === 'backspace') els.input.value = codePoints(els.input.value).slice(0, -1).join('');
    else if (key.dataset.pad === 'submit') submitTyped();
  });

  els.choices.addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('.choice');
    if (button?.dataset.value !== undefined) submit(button.dataset.value);
  });

  els.done.addEventListener('click', event => {
    const chosen = (event.target as Element).closest<HTMLElement>('[data-suggestion]')?.dataset.suggestion;
    const suggestion = suggestions(data.get()).find(({ id }) => id === chosen);
    if (suggestion) {
      // Changing what is practised brings up the next card.
      data.update(state => updateSettings(state, suggestion.changes));
      return;
    }
    const button = (event.target as Element).closest<HTMLElement>('[data-done]');
    if (!button) return;
    if (button.dataset.done === 'continue') {
      next();
      return;
    }
    if (button.dataset.done === 'finish') {
      data.update(state => finishNow(state, Date.now()));
      next();
      return;
    }
    if (button.dataset.done === 'missed') {
      const items = missedItems(session.get());
      session.update(clearMissed);
      drill('what you missed', items);
      return;
    }
    const more = { more: learnMore, reviews: reviewMore }[button.dataset.done ?? ''] ?? practiseExtra;
    session.update(more);
    next();
  });

  els.typo.addEventListener('click', () => {
    const before = session.get();
    apply(forgiveTypo(data.get(), before, Date.now()), before);
  });

  els.undo.addEventListener('click', () => {
    const restored = undoAnswer(session.get(), performance.now());
    if (!restored?.session.card) return;
    data.update(() => restored.state);
    session.update(() => restored.session);
    renderCard(restored.session.card);
  });

  els.prompt.addEventListener('click', () => {
    const { card } = session.get();
    if (card?.direction === 'listen' || card?.intro) void say(card.item);
  });
  els.reading.addEventListener('click', () => {
    const { card } = session.get();
    if (!card || card.answered) return;
    if (card.direction === 'read') session.update(revealCard);
    setHtml(els.prompt, promptMarkup(card.item, true));
    els.reading.hidden = true;
    if (modeOf(card) === 'type') els.input.focus();
  });
  els.skip.addEventListener('click', () => submit(null));
  els.nextButton.addEventListener('click', next);
  els.learn.addEventListener('click', learn);
  els.speak.addEventListener('click', () => {
    const item = session.get().card?.item;
    if (item) void say(item);
  });
  els.drillExit.addEventListener('click', () => {
    session.update(endDrill);
    next();
  });
  els.feedback.addEventListener('click', event => {
    const target = (event.target as Element).closest<HTMLElement>('[data-leave]')?.dataset.leave;
    if (target === 'drill') {
      session.update(endDrill);
      next();
    } else if (target === 'rows' || target === 'mistakes') {
      leave(target);
    }
  });

  els.info.addEventListener('toggle', () => {
    if (!els.info.open) return;
    session.update(revealCard);
    void mountStrokeOrder(els.infoBody.querySelector<HTMLElement>('.stroke-order'));
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) session.update(markUntimed);
  });

  document.addEventListener('keydown', event => {
    const { card } = session.get();
    const target = event.target as Element;
    if (!card || !isActive() || target.matches('input, textarea') || document.querySelector('dialog[open]')) return;
    if (card.intro && !card.answered) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      learn();
    } else if (!card.answered && modeOf(card) === 'choose' && /^[1-4]$/.test(event.key)) {
      const choice = card.choices[Number(event.key) - 1];
      if (choice !== undefined) submit(choice);
    } else if (card.answered && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      next();
    }
  });

  onVoicesChanged(() => {
    if (settings().direction === 'listen' && !session.get().card) next();
  });

  data.subscribe(renderChrome);
  session.subscribe(renderChrome);

  function drill(label: string, items: KanaItem[]): void {
    session.update(s => startDrill(s, { label, items }));
    next();
  }

  bindInfoLinks(els.infoBody, kana => dialog.open(kana), drill);
  // An introduction shows a shorter panel; this brings back everything about the character.
  onDelegate(els.infoBody, '[data-more-info]', () => {
    const { card } = session.get();
    if (!card) return;
    setHtml(els.infoBody, renderInfo(card.item, data.get()));
    void mountStrokeOrder(els.infoBody.querySelector<HTMLElement>('.stroke-order'));
  });
  bindInfoLinks(els.done, kana => dialog.open(kana), drill);

  // Acting on the card on screen moves on to the next one; a card being drilled stays, as drills are chosen by hand.
  const afterAction = (id: string) => {
    const { card, drill: drilling } = session.get();
    if (card?.item.id !== id) return;
    if (drilling) setHtml(els.infoBody, renderInfo(card.item, data.get()));
    else next();
  };
  bindCardActions(els.infoBody, data, afterAction);
  bindCardActions(els.feedback, data, afterAction);

  // A card can also be suspended from the dialog or on another device.
  data.subscribe((state, previous) => {
    if (state.suspensions === previous.suspensions) return;
    const { card, drill: drilling } = session.get();
    if (card && !drilling && isSuspended(state, card.item.id) && !isSuspended(previous, card.item.id)) next();
  });

  return {
    next,
    focus() {
      const { card } = session.get();
      // Coming back to a finished session, something may have come due since.
      if (!card) next();
      if (!card || card.answered) return;
      if (card.intro) {
        els.learn.focus();
        return;
      }
      if (card.direction === 'listen') void say(card.item);
      if (modeOf(card) === 'type') els.input.focus();
    },
    drill,
  };
}
