# Example sentences

Who wrote the example sentences on the word cards. They come from [Tatoeba](https://tatoeba.org), a collection of
sentences and translations written by its members, under [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/).

`SOURCES.tsv` lists the Japanese sentence and the English translation of each with their authors. The original of a
sentence is at `https://tatoeba.org/sentences/show/` followed by its number. Sentences without an author come from the
[Tanaka Corpus](https://www.edrdg.org/wiki/index.php/Tanaka_Corpus), which Tatoeba started from.

**Changes made to the originals:** the readings are written in another format, and the translations use curly quotation
marks and apostrophes.

The sentences themselves are in `src/word-sentences-data.ts`. Refresh both with `node scripts/fetch-sentences.ts`, which
needs bzip2 and downloads about 150 MB. It chooses them automatically (see `scripts/pick-sentences.ts`): the word has to
be read as on its card, sentences by native speakers with checked readings are preferred, and so are short ones without
kanji above the word's level. Sentences about unsuitable subjects, or that a member marked as wrong, are left out. A few
sentences for N5 and N4 words are written by hand, in `scripts/own-sentences.ts`, which also lists sentences to skip.
