/**
 * Paragraph-level HTML chunker (S6, KB agronomy structure PR).
 *
 * TipTap serialises article content as block-level HTML (p, h1-h6, li,
 * blockquote, table cells). This splits on those block boundaries so each
 * retrieval chunk is one coherent paragraph/step - the unit a spray
 * procedure or harvest protocol actually reasons in, not an arbitrary
 * character window. A Markdown article divides at its blank lines instead.
 * It is the only way a farm's text reaches retrieval: published articles, and
 * never journal, plan or stock rows. (A developer script that turned those
 * rows into chunks was removed 2026-12-24.)
 */

/**
 * Closing tags that mark a block-level boundary in TipTap HTML output.
 * Non-capturing group is load-bearing: `String.split()` on a regex WITH a
 * capturing group would splice the captured text back into the result
 * array between segments — `(?:...)` discards the matched delimiter
 * cleanly instead.
 */
const BLOCK_CLOSE_TAG = /<\/(?:p|h[1-6]|li|blockquote|td|th)>/gi;
/**
 * A tag is one HTML has: «под <5 °C или над >25 °C», «a<b, c>d» and
 * «<https://agrent.bg>» are text.
 */
const TAG_NAMES = 'a|abbr|article|aside|audio|b|blockquote|br|button|caption|cite|code|col|colgroup|dd|del|details|div|dl|dt|em|figcaption|figure|font'
    + '|footer|form|h[1-6]|head|header|hr|html|body|i|iframe|img|input|ins|kbd|label|li|main|mark|nav|ol|p|path|picture|pre|q|s|samp|script|section'
    + '|small|source|span|strike|strong|style|sub|summary|sup|svg|table|tbody|td|tfoot|th|thead|time|title|tr|tt|u|ul|var|video|wbr';
const ANY_TAG = new RegExp(`</?(?:${TAG_NAMES})(?:[\\s/][^<>]*)?>`, 'gi');
/** Where text with no block tags (a Markdown article) is divided. */
const BLANK_LINE = /\r?\n[^\S\n]*\r?\n/;
/**
 * The longest passage, which bounds what reaches the embedding call. A longer
 * block becomes several passages: until 2026-12-25 its tail was thrown away,
 * and a whole Markdown article was one block.
 *
 * One under the old limit of 4000 on purpose: a stored passage of exactly 4000
 * characters is one the old code cut, which is how `runKnowledgeResync` finds
 * the articles to divide again.
 */
export const MAX_CHUNK_CHARS = 3999;
/** The end of a sentence. Not «2.» before a step, nor «мл.» before «на декар». */
const SENTENCE_END = /(?<=[^\d\s][.!?;]) (?=[\p{Lu}\d-])/gu;

function stripAndCollapse(segment: string): string {
    return segment.replace(ANY_TAG, ' ').replace(/\s+/g, ' ').trim();
}

/** Where to end a passage that begins `text`: a sentence, else a word, else the limit. */
function cutPoint(text: string): number {
    const window = text.slice(0, MAX_CHUNK_CHARS + 1);
    const sentence = [...window.matchAll(SENTENCE_END)].at(-1)?.index ?? 0;
    // A sentence end near the start would leave a scrap and a long remainder.
    if (sentence >= MAX_CHUNK_CHARS / 2) return sentence;
    const word = window.lastIndexOf(' ');
    if (word > 0) return word;
    // One unbroken run of characters. Never through the middle of a pair.
    return /[\uD800-\uDBFF]/.test(text[MAX_CHUNK_CHARS - 1]) ? MAX_CHUNK_CHARS - 1 : MAX_CHUNK_CHARS;
}

function withinLimit(text: string): string[] {
    const parts: string[] = [];
    let rest = text;
    while (rest.length > MAX_CHUNK_CHARS) {
        const at = cutPoint(rest);
        parts.push(rest.slice(0, at));
        rest = rest.slice(at).trimStart();
    }
    if (rest) parts.push(rest);
    return parts;
}

/**
 * Split an article into paragraph-level passages, and drop none of its text.
 *
 * Text with block tags divides at them. Text without any (the Markdown an
 * article may be written in, or a plain note) divides at its blank lines.
 * Returns [] for empty input.
 *
 * Pure function - no I/O, no chunkIndex/tenantId/id assignment (the
 * caller, services/knowledge-chunks.ts, owns row construction).
 */
export function chunkHtmlByParagraph(html: string | null | undefined): string[] {
    if (!html) return [];
    const byTag = html.split(BLOCK_CLOSE_TAG);
    const blocks = byTag.length > 1 ? byTag : html.split(BLANK_LINE);
    return blocks.map(stripAndCollapse).flatMap(withinLimit);
}
