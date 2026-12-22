import { classifyAdvisoryIntent } from './classify-intent';

/**
 * Is this text something an AI hint or explanation must never show? Dosage and
 * chemical-mixing are `classifyAdvisoryIntent`'s two prescription intents;
 * reusing it keeps ONE definition of "a dose" in the product rather than a
 * second regex that drifts. Regulatory text is not a prescription and is left
 * alone.
 */
export function isPrescriptive(text: string): boolean {
    const intent = classifyAdvisoryIntent(text);
    return intent === 'dosage' || intent === 'chemical-mixing';
}

/** Split into sentences, drop the prescriptive ones, count what went. */
export function withoutPrescriptions(text: string): { text: string; dropped: number } {
    const sentences = text.split(/(?<=[.!?…])\s+/).filter((s) => s.trim().length > 0);
    const kept = sentences.filter((s) => !isPrescriptive(s));
    return { text: kept.join(' ').trim(), dropped: sentences.length - kept.length };
}
