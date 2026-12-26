/**
 * The two 409s on a queued edit that are not about a newer version of the row.
 * Both are about the harvest's lot, and in both nothing was written.
 *
 * `JOURNAL_HARVEST_LOT_EXISTS`: an edit may put its harvest in stock (`harvest`
 * in the body), and the server does that once per entry. Sending the same body
 * again can never succeed; sending it without `harvest` can.
 *
 * `JOURNAL_HARVEST_LOT_STANDS`: the edit says the entry is no longer a finished
 * harvest while its lot is in stock. The same body lands once a person has
 * withdrawn the harvest on that lot.
 *
 * Both drains park every 409 with its body, `public/sw.js` included, so the
 * banner and «keep mine» can tell these apart with no change there.
 */
import { readRefusalCode } from './sync';

/** The message is the server's sentence, in the caller's language. */
export class HarvestLotError extends Error {
    constructor(
        message: string,
        public readonly lotCode: string,
    ) {
        super(message);
        this.name = new.target.name;
    }
}
export class HarvestLotExistsError extends HarvestLotError {}
export class HarvestLotStandsError extends HarvestLotError {}

const REFUSALS: Record<string, typeof HarvestLotError> = {
    JOURNAL_HARVEST_LOT_EXISTS: HarvestLotExistsError,
    JOURNAL_HARVEST_LOT_STANDS: HarvestLotStandsError,
};

/** The refusal in a fresh or parked 409 body, or null for any other conflict. */
export function harvestLotRefusal(server: unknown): HarvestLotError | null {
    const code = readRefusalCode(server);
    const Refusal = code ? REFUSALS[code] : undefined;
    if (!code || !Refusal) return null;
    const { message, details } = (server as { error: { message?: string; details?: { lotCode?: string } } }).error;
    return new Refusal(message ?? code, details?.lotCode ?? '');
}

/** The same edit, without putting the harvest in stock. */
export function withoutHarvest(body: unknown): unknown {
    if (typeof body !== 'object' || body === null) return body;
    const rest = { ...(body as Record<string, unknown>) };
    delete rest.harvest;
    return rest;
}
