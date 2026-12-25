/** Latin letters from which a text counts as written, not named: a short paragraph. */
const ENGLISH_MIN_LETTERS = 200;

/**
 * Which language a farm wrote an article in, when nobody said.
 *
 * The New Article dialog asks for none, so every article used to be stored as
 * `en`. Retrieval ranks a passage in the asker's language higher, so a farm's
 * own Bulgarian procedure lost to unrelated shared passages.
 *
 * Bulgarian when most of its letters are Cyrillic. Most, not any: an English
 * article that names «жълта ръжда» is still English, and a Bulgarian one naming
 * Latin products is still Bulgarian. English when there is a paragraph or more
 * of Latin text and almost nothing in Cyrillic. `null` when the text does not
 * say: a title with no body yet, often a product name, or a mixture. The caller
 * then uses the author's app language. Markup is removed first, because `<p>`
 * and `&nbsp;` are Latin letters too.
 *
 * Migration `20261224110000_knowledge_retrieval_hardening` applied the
 * Bulgarian half once, in SQL, to the articles stored before this existed.
 */
export function articleLanguageFromText(...texts: Array<string | null | undefined>): 'bg' | 'en' | null {
    const text = texts
        .filter(Boolean)
        .join(' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&#?[a-z0-9]+;/gi, ' ');
    const cyrillic = text.match(/[\u0400-\u04FF]/g)?.length ?? 0;
    const latin = text.match(/[A-Za-z]/g)?.length ?? 0;
    if (cyrillic > latin) return 'bg';
    return latin >= ENGLISH_MIN_LETTERS && cyrillic * 10 <= latin ? 'en' : null;
}
