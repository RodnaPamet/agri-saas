/**
 * The one 409 on a queued edit that is not about a newer version of the row.
 *
 * An edit may put its harvest in stock (`harvest` in the body), and the server
 * does that once per entry. When the lot is there already it answers
 * `JOURNAL_HARVEST_LOT_EXISTS` and writes nothing. Sending the same body again
 * can never succeed; sending it without `harvest` can.
 *
 * Both drains park every 409 with its body, `public/sw.js` included, so the
 * banner and «keep mine» can tell this one apart with no change there.
 */
import { readRefusalCode } from './sync';

const HARVEST_LOT_EXISTS = 'JOURNAL_HARVEST_LOT_EXISTS';

/** The message is the server's sentence, in the caller's language. */
export class HarvestLotExistsError extends Error {
    constructor(
        message: string,
        public readonly lotCode: string,
    ) {
        super(message);
        this.name = 'HarvestLotExistsError';
    }
}

/** The refusal in a fresh or parked 409 body, or null for any other conflict. */
export function harvestLotExists(server: unknown): HarvestLotExistsError | null {
    if (readRefusalCode(server) !== HARVEST_LOT_EXISTS) return null;
    const { message, details } = (server as { error: { message?: string; details?: { lotCode?: string } } }).error;
    return new HarvestLotExistsError(message ?? HARVEST_LOT_EXISTS, details?.lotCode ?? '');
}

/** The same edit, without putting the harvest in stock. */
export function withoutHarvest(body: unknown): unknown {
    if (typeof body !== 'object' || body === null) return body;
    const rest = { ...(body as Record<string, unknown>) };
    delete rest.harvest;
    return rest;
}
