/**
 * RAG context builder (feat/ai-rag).
 *
 * Turns the retrieved chunks into a system prompt that (1) lists them as
 * numbered, citable sources and (2) instructs the model to answer ONLY
 * from them, cite by number, and say "I don't have that in my sources"
 * when the answer is not supported. This is what makes the general model
 * behave like a grounded agricultural assistant — it answers from the
 * retrieved corpus, with citations, instead of free-associating.
 *
 * It answers in the question's language: a Bulgarian question often retrieves
 * English passages, and nothing else tells the model which language to use. The
 * fixed refusal is the one exception and the prompt says so, because
 * `isNoSourcesAnswer` matches it.
 *
 * Mirrors the shape of `src/app-layer/ai/risk-assessment/prompt-builder.ts`
 * (a system-prompt assembler that returns a plain string).
 */
import type { RetrievedChunk } from './retrieve';

/** The exact refusal string the model is told to emit when unsupported. */
export const NO_SOURCES_ANSWER = "I don't have that in my sources.";

/** What a model wraps the refusal in: quotes, emphasis, a trailing citation. */
const WRAPPING = /^[\s"'«»„“”‘’`*_]+|(?:\[\d+(?:\s*,\s*\d+)*\]|[\s"'«»„“”‘’`*_.!])+$/gu;

function bareRefusal(text: string): string {
    return text.replace(/’/g, "'").replace(WRAPPING, '').replace(/\s+/g, ' ').toLowerCase();
}

/**
 * The refusal, and its plain Bulgarian translations: a model told to answer in
 * the question's language may translate the sentence it was told to repeat. An
 * unrecognised one would be shown as an answer, with every rejected passage
 * beside it as its source.
 */
const BARE_REFUSALS = new Set(
    [
        NO_SOURCES_ANSWER,
        'Нямам това в източниците си.',
        'Нямам това в моите източници.',
        'Нямам тази информация в източниците си.',
        'Нямам такава информация в източниците си.',
    ].map(bareRefusal),
);

/**
 * Whether the whole answer IS the fixed refusal: the model read its sources
 * and found no answer in them. Tolerates what a model adds around a sentence
 * it was told to repeat (quotes, a missing full stop, a trailing `[1]`).
 * An answer that merely contains the phrase beside other text is not one.
 */
export function isNoSourcesAnswer(answer: string): boolean {
    // No refusal is this long, and `WRAPPING` is slow on a long run of stops.
    if (answer.length > 200) return false;
    return BARE_REFUSALS.has(bareRefusal(answer));
}

/** The refusal as the last sentence of a longer line. */
const TRAILING_REFUSAL = /(?<=[.!?\]»”"*])\s+["'“*_]{0,3}I don['’]t have that in my sources\.?["'”*_]{0,3}\s*$/i;

/**
 * The answer with the fixed refusal at its end said as `sentence`. A model that
 * explains, with citations, what the sources do say sometimes closes with the
 * sentence it was told to use alone, in English whatever was asked (evaluation
 * run of 25 December 2026). It is translated and never taken away: it may be the
 * only thing that says a part of the question was not answered.
 */
export function sayTrailingRefusalAs(answer: string, sentence: string): string {
    const lines = answer.trimEnd().split('\n');
    const last = lines.at(-1)!;
    if (lines.length > 1 && isNoSourcesAnswer(last)) return [...lines.slice(0, -1), sentence].join('\n');
    return answer.replace(TRAILING_REFUSAL, () => ` ${sentence}`);
}

/**
 * Build the grounding system prompt from the retrieved chunks.
 *
 * Each chunk is rendered as `[n] (source) text`, so the model can cite
 * `[1]`, `[2]`, … The instruction block forces source-only answering +
 * citation + the explicit refusal phrase.
 */
export function buildContext(chunks: RetrievedChunk[], query: string): string {
    const parts: string[] = [
        'You are an agricultural knowledge assistant. Answer the user\'s ' +
            'question using ONLY the numbered sources below. Do not use any ' +
            'outside knowledge.',
        '',
        '## Rules',
        '- Answer ONLY from the sources. Never invent facts not in them.',
        '- Cite every claim with its source number in square brackets, e.g. [1] or [2][3]. ' +
            'The cited source must itself state the claim: leave out what no source states.',
        '- Write the answer in the language of the question, whatever language the sources are in.',
        '- If the sources do not contain the answer, reply with EXACTLY this English sentence and nothing else, ' +
            `whatever language the question is in: "${NO_SOURCES_ANSWER}"`,
        '- Be concise and practical. Prefer the most specific source.',
        '',
        '## Sources',
    ];

    if (chunks.length === 0) {
        parts.push('(no sources retrieved)');
    } else {
        chunks.forEach((chunk, i) => {
            const n = i + 1;
            // Collapse internal whitespace so a single source is one block.
            const text = chunk.text.replace(/\s+/g, ' ').trim();
            parts.push(`[${n}] (${chunk.source}) ${text}`);
        });
    }

    parts.push('');
    parts.push('## Question');
    parts.push(query.trim());

    return parts.join('\n');
}
