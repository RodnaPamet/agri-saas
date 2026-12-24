import { looksLikeEgn } from '@/lib/bg-identifiers';
import { codedBadRequest } from '@/lib/errors/types';

/**
 * The УРН, the number a farm is registered under as an agricultural producer
 * (OD76). It is the only number a farmer who is a natural person has.
 *
 * No published source for its exact length was found, so the range is wide on
 * purpose, and there is no checksum here because none is known. Do not add one
 * from memory: it would refuse real farms. What catches a wrong number is the
 * staff check against a document.
 */
const URN_SHAPE = /^\d{4,20}$/;

/** The number as it is hashed and compared: people type it with spaces. */
export function normaliseUrn(value: string): string {
    return value.replace(/\s+/g, '');
}

/**
 * Is there an ЕГН in this text, alone or among other characters?
 *
 * Every row of neighbouring digit groups that adds up to ten digits is looked
 * at, whatever separates them except a letter: «750101 1234» is seen, also with
 * a dash or an invisible space inside, and also after another number. Ten digits
 * typed inside a longer unbroken number are not: that is one number. Returns a
 * boolean and nothing else, for the reason `looksLikeEgn` gives.
 *
 * About one 10-digit number in a hundred looks like an ЕГН without being one.
 * If a farm's УРН is such a number it is refused here, and that is the chosen
 * direction: the other one stores somebody's ЕГН.
 */
export function carriesEgn(value: string): boolean {
    return value.split(/\p{L}+/u).some((stretch) => {
        const groups = stretch.match(/\d+/g) ?? [];
        return groups.some((_, from) => {
            let joined = '';
            for (let i = from; i < groups.length && joined.length < 10; i += 1) joined += groups[i];
            return looksLikeEgn(joined);
        });
    });
}

/** Refuse an ЕГН in a УРН field: before the value is hashed, stored or logged. */
export function assertNoEgnAsUrn(value: string): void {
    if (carriesEgn(value)) {
        throw codedBadRequest(
            'URN_LOOKS_LIKE_EGN',
            'That looks like a personal identity number (ЕГН) rather than a farm registration number (УРН).',
        );
    }
}

/** The УРН ready to be hashed, or a refusal that says which mistake it is. */
export function usableUrn(value: string): string {
    // ЕГН first, as in `assertUsableEik` and for its reason.
    assertNoEgnAsUrn(value);
    const urn = normaliseUrn(value);
    if (!isUrnShaped(urn)) {
        throw codedBadRequest('URN_INVALID', 'That is not a valid УРН. It is a number, digits only.');
    }
    return urn;
}

export function isUrnShaped(normalised: string): boolean {
    return URN_SHAPE.test(normalised);
}
