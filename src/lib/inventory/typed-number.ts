/**
 * What a person typed into a quantity or price field.
 *
 * Three answers, because the forms need three: `null` for an empty field (a
 * price may be left out), `NaN` for something that is not a number, and the
 * number. A Bulgarian keyboard types a decimal comma and people group
 * thousands with a space, so both are read; anything with two separators
 * («1.200,5») is refused rather than guessed.
 *
 * No sign: stock comes in and prices are paid, neither is ever negative.
 */
const PLAIN_NUMBER = /^\d+(?:[.,]\d*)?$/;

export function parseTypedNumber(raw: string): number | null {
    const compact = raw.replace(/\s/g, '');
    if (compact === '') return null;
    return PLAIN_NUMBER.test(compact) ? Number(compact.replace(',', '.')) : NaN;
}
