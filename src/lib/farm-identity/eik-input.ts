import { isValidEik, looksLikeEgn } from '@/lib/bg-identifiers';
import { codedBadRequest } from '@/lib/errors/types';

/**
 * Refuse an ЕИК that cannot be one, before it is hashed or stored.
 *
 * So a number that cannot exist never creates a row, never creates an index
 * entry, and never becomes a collision candidate — which keeps DISPUTED meaning
 * "two farms claim this" rather than "someone typed it wrong". Neither refusal
 * is uniformity-constrained: both are statements about the digits, and leak
 * nothing about who holds the number.
 *
 * One spelling, for the two places a farm submits its number: creating the farm
 * and adding the number afterwards.
 */
export function assertUsableEik(eik: string): void {
    // ЕГН first. It is a personal identifier, and the point of the check is to
    // refuse it rather than to store it — so this must precede any handling
    // that could persist the value, including the hash.
    if (looksLikeEgn(eik)) {
        throw codedBadRequest(
            'EIK_LOOKS_LIKE_EGN',
            'That looks like a personal identity number (ЕГН) rather than a company number (ЕИК).',
        );
    }
    if (!isValidEik(eik)) {
        throw codedBadRequest('EIK_INVALID', 'That is not a valid ЕИК — the checksum does not match.');
    }
}
