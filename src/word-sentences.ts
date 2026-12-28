import { registerWordSentences } from './examples.ts';

let loading: Promise<void> | undefined;

// Loads the example sentences of the word cards (a separate file in the build) once. Nothing waits for them: until
// they are here, a card shows the few sentences the app comes with. After a failure, the next call tries again.
export function loadWordSentences(): Promise<void> {
  loading ??= import('./word-sentences-data.ts').then(
    ({ WORD_SENTENCES }) => registerWordSentences(WORD_SENTENCES),
    (error: unknown) => {
      loading = undefined;
      throw error;
    },
  );
  return loading;
}
