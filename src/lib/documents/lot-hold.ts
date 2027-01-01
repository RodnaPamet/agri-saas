/**
 * How long a file linked to a lot is kept: at least three years (owner decision,
 * 31 December 2026), and longer when the farm's own setting says so.
 *
 * The three years run from the day the file was LINKED. A lot has other dates
 * (received, harvested, recorded), and a file is always linked after them, so
 * this is the one reading that is never shorter than any of the others.
 *
 * The rule is written once and applied in two places:
 *  - linking moves the document's own `expiresOn`, which is all the retention
 *    sweep reads. A later link moves it again. Nothing moves it back: taking a
 *    file off a lot must not have it deleted the next morning.
 *  - while it is linked and those years last, nobody deletes it by hand.
 */
import { addMonthsToDay, dayAfter, farmDay } from './day-arithmetic';

export const LOT_DOCUMENT_HOLD_MONTHS = 36;

/**
 * The first day on which a file linked at `linkedAt` may go. The day after three
 * full years, because the sweep runs in the morning OF the day it is given.
 */
export function lotHoldUntil(linkedAt: Date): string {
    return dayAfter(addMonthsToDay(farmDay(linkedAt), LOT_DOCUMENT_HOLD_MONTHS));
}

/** The document's expiry once it is linked. «Без срок» stays without one. */
export function expiryWithHold(expiresOn: string | null, linkedAt: Date): string | null {
    if (expiresOn === null) return null;
    const until = lotHoldUntil(linkedAt);
    return expiresOn >= until ? expiresOn : until;
}

/** The day until which its newest link keeps a document from being deleted, or null when none does. */
export function heldUntil(newestLinkAt: Date | null | undefined, now: Date = new Date()): string | null {
    if (!newestLinkAt) return null;
    const until = lotHoldUntil(newestLinkAt);
    return farmDay(now) < until ? until : null;
}
