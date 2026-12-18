/**
 * The keyword branch's terms (roadmap A4, owner decision 2026-12-18).
 *
 * `retrieve()`'s keyword branch used to match the WHOLE question as one
 * substring (`text ILIKE '%<question>%'`), which a natural question never is:
 * measured with the `retrieval-recall` eval suite, keyword-only recall@1/3/5
 * was 0.000 over 44 Bulgarian questions (agri-saas#3538). And that branch is
 * the ONLY result whenever the embedding call fails, so a farmer asking in
 * plain words got nothing back.
 *
 * This module splits a question into its content words; the branch then
 * matches a chunk holding ANY of them and ranks by how many it holds. Pure,
 * no I/O, so it is unit-tested on its own.
 *
 * The rules, in order:
 *
 *   1. A word is a maximal run of Unicode letters and digits (`\p{L}\p{N}`),
 *      so punctuation, dashes and quotes split, and Cyrillic, Latin and
 *      numbers are all words. "39-та" is "39" and "та".
 *   2. Lower-cased with `toLocaleLowerCase('bg')` — the product is
 *      Bulgarian-first, and the result is matched case-insensitively anyway.
 *   3. Shorter than {@link MIN_TERM_LENGTH} letters is dropped: Bulgarian's
 *      two-letter particles (да, се, на, от, ли, ще, по) carry nothing, and a
 *      one- or two-letter substring matches almost every chunk.
 *   4. A stop word (a small Bulgarian and English list of question and
 *      function words, {@link STOP_WORDS}) is dropped. A term in a chunk is
 *      only evidence when the chunk would NOT hold it anyway, and every
 *      passage holds "как" or "with" somewhere.
 *   5. Repeats are dropped (first occurrence kept).
 *   6. At most {@link MAX_TERMS} terms survive, and they are the LONGEST
 *      ones, ties broken by first occurrence, returned in question order.
 *      Longest rather than first because, once stop words are gone, a short
 *      word is the likelier to be a leftover function word or a substring of
 *      unrelated words ("сеи" sits inside many), while long words are the
 *      domain nouns (пшеницата, ферментацията, вегетацията) that pick out a
 *      passage. The cap bounds the SQL (one ILIKE per term) whatever a caller
 *      sends.
 *
 * An empty result means "nothing to match on", and the branch then reads
 * nothing at all — never the whole table.
 *
 * ## A prefix, not a stemmer — chosen by measurement
 *
 * Bulgarian inflects (пшеница / пшеницата / пшеници, сея / сеитба). A
 * substring match already covers a SUFFIX the passage adds — "пшеница" is
 * inside "пшеницата" — but not one the QUESTION adds: "пшеницата" is not
 * inside "пшеница". So a word longer than {@link TERM_PREFIX_LENGTH} letters
 * is cut to that many, a crude stand-in for a stemmer (there is none in the
 * repository, and none was added for this).
 *
 * The length was measured, not guessed: the 44 `retrieval-recall` questions
 * scored against the 44 GLOBAL passages with the branch's own ranking, for no
 * cut and cuts of 4 to 8 letters. No cut: recall@5 0.909; 5 letters: 1.000
 * with the best recall@3 (0.955); 4 letters: the best recall@1 (0.705) but a
 * four-letter stem is a fragment of many unrelated words, and that noise grows
 * with the corpus while the measurement's corpus is small. The table is in
 * `docs/implementation-notes/2026-12-18-rag-keyword-tokens.md`.
 */

/** Words shorter than this are dropped (rule 3). */
export const MIN_TERM_LENGTH = 3;

/** At most this many terms reach the query (rule 6). */
export const MAX_TERMS = 8;

/**
 * A term longer than this is cut to its first `TERM_PREFIX_LENGTH` letters,
 * so an inflected question word still finds the passage's other form
 * ("пшеницата" → "пшени" finds "пшеница" and "пшеници"). `null` disables
 * the cut. The value is the measured one — see the module doc.
 */
export const TERM_PREFIX_LENGTH: number | null = 5;

/**
 * Question and function words that every passage holds, so their presence is
 * no evidence (rule 4). Lower-case; only words of {@link MIN_TERM_LENGTH} or
 * more letters need listing, since shorter ones are dropped anyway.
 */
export const STOP_WORDS: ReadonlySet<string> = new Set([
    // Bulgarian — question words
    'как', 'кога', 'каква', 'какво', 'какви', 'какъв', 'колко', 'колкото',
    'кой', 'коя', 'кое', 'кои', 'кого', 'кому', 'къде', 'откъде', 'докъде',
    'защо', 'дали', 'доколко',
    // Bulgarian — modal and auxiliary verbs
    'мога', 'може', 'можем', 'можете', 'могат', 'трябва', 'трябват',
    'има', 'имат', 'няма', 'нямат', 'съм', 'сме', 'сте', 'бъде', 'бъдат',
    'бил', 'била', 'било', 'били', 'беше', 'бяха', 'стане', 'става',
    // Bulgarian — pronouns and determiners
    'това', 'тази', 'този', 'тези', 'тоя', 'той', 'тя', 'тях', 'тям', 'него',
    'нея', 'нас', 'вас', 'мен', 'мене', 'тебе', 'които', 'която', 'който',
    'което', 'мой', 'моя', 'моят', 'моите', 'мои', 'свой', 'своя', 'своите',
    'наш', 'нашия', 'нашата', 'нашите', 'един', 'една', 'едно', 'едни',
    'всеки', 'всяка', 'всяко', 'всички', 'нещо', 'нищо', 'някой', 'някоя',
    'някое', 'някои', 'такъв', 'такава', 'такова', 'такива',
    // Bulgarian — prepositions, conjunctions, particles, adverbs
    'със', 'при', 'през', 'след', 'преди', 'без', 'над', 'под', 'към', 'във',
    'между', 'срещу', 'около', 'чрез', 'заради', 'докато', 'когато', 'ако',
    'като', 'както', 'също', 'само', 'още', 'вече', 'тук', 'там', 'сега',
    'тогава', 'така', 'много', 'малко', 'най', 'или', 'нито', 'обаче',
    'защото', 'затова', 'точно', 'наистина', 'изобщо', 'нали', 'подред',
    // English
    'the', 'and', 'how', 'what', 'when', 'where', 'which', 'who', 'whom',
    'why', 'with', 'for', 'from', 'that', 'this', 'these', 'those', 'can',
    'could', 'should', 'would', 'will', 'does', 'did', 'are', 'was', 'were',
    'has', 'have', 'had', 'into', 'onto', 'about', 'any', 'all', 'not',
    'but', 'you', 'your', 'its', 'there', 'their', 'them', 'then', 'than',
    'much', 'many', 'more', 'most', 'some', 'per', 'also', 'only', 'just',
    'our', 'out', 'off', 'over', 'under', 'between', 'after', 'before',
]);

const WORD = /[\p{L}\p{N}]+/gu;

export interface KeywordTermOptions {
    /** Overrides {@link TERM_PREFIX_LENGTH}; for the measurement only. */
    prefixLength?: number | null;
}

/** The content words of `query` (see the module doc for the rules). */
export function keywordTerms(query: string, opts: KeywordTermOptions = {}): string[] {
    const prefixLength = opts.prefixLength === undefined ? TERM_PREFIX_LENGTH : opts.prefixLength;
    const seen = new Set<string>();
    // `length` is the WORD's length before any prefix cut: rule 6 keeps the
    // longest words, and a cut would make every long word tie.
    const candidates: Array<{ term: string; length: number; order: number }> = [];
    for (const match of query.matchAll(WORD)) {
        const letters = [...match[0].toLocaleLowerCase('bg')];
        if (letters.length < MIN_TERM_LENGTH) continue;
        const word = letters.join('');
        if (STOP_WORDS.has(word)) continue;
        const term =
            prefixLength != null && letters.length > prefixLength ? letters.slice(0, prefixLength).join('') : word;
        if (seen.has(term)) continue;
        seen.add(term);
        candidates.push({ term, length: letters.length, order: candidates.length });
    }
    if (candidates.length <= MAX_TERMS) return candidates.map((c) => c.term);
    return candidates
        .slice()
        .sort((a, b) => b.length - a.length || a.order - b.order)
        .slice(0, MAX_TERMS)
        .sort((a, b) => a.order - b.order)
        .map((c) => c.term);
}
