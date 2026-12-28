/**
 * The deletion ledger (#3762, ADR 0002 OD69): a record of deletions kept
 * OUTSIDE the database, so that deletions made after a backup can be applied
 * again after a restore. Opaque ids, the kind and times. Never a name, an
 * address or content.
 *
 * ## The job looks for deletions; no deletion calls the ledger
 *
 * `DeletionLedgerEntry` holds what has been noted and whether it has reached
 * the bucket. Every minute the job compares it with the deletions the database
 * itself shows and notes the ones that are missing (`MISSING_ENTRIES_SQL`). So
 * a ledger that is broken, full or switched off cannot slow, block or undo a
 * deletion, a new way to delete an account needs no call here, and an outage
 * leaves a backlog rather than a hole.
 *
 * What that cannot see: a request (or a farm's deletion) made AND withdrawn between two runs, or before
 * the first one. A copy taken between the two still holds the request, and
 * nothing here says it was withdrawn. So the operator's command names every
 * pending request the ledger does not confirm (`findUnconfirmedRequests`).
 *
 * No imports but zod and a constant: `/api/readyz` and the operator's command
 * read this too.
 */
import { z } from 'zod';

import { BACKUP_COPY_MAX_DAYS } from './farm-retention';

export const DELETION_LEDGER_KINDS = [
    /** `subjectId` is the User id. */
    'ERASED',
    /** `at` is the ORIGINAL request, so the 30 days are not restarted. */
    'DELETION_REQUESTED',
    /** `requestedAt` names the request that was withdrawn; `at` is when the account was last changed. */
    'DELETION_CANCELLED',
    /** `subjectId` is the message's own id. */
    'DM_RETRACTED',
    /** `subjectId` is the post's own id. */
    'POST_RETRACTED',
    /** `subjectId` is the «Борса» message's own id. */
    'EXCHANGE_MESSAGE_RETRACTED',
    /** `subjectId` is the farm's id; `at` is `Tenant.deletedAt`, so its 30 days are not restarted. */
    'FARM_DELETED',
    /** The operator took a farm's deletion back. `requestedAt` names that deletion. */
    'FARM_RESTORED',
    /** Erased for good. `requestedAt` is the deletion: the diary is kept for years counted from it. */
    'FARM_ERASED',
] as const;

export type DeletionLedgerKind = (typeof DELETION_LEDGER_KINDS)[number];

/** Taking a deletion back. Safe to apply outside the operator's window, and dangerous to leave out. */
export const TAKES_BACK: readonly DeletionLedgerKind[] = ['DELETION_CANCELLED', 'FARM_RESTORED'];

/** The kinds that say which earlier deletion or request they are about. */
const NAMES_AN_EARLIER_ONE: readonly DeletionLedgerKind[] = [...TAKES_BACK, 'FARM_ERASED'];

/** An entry is useful only while a backup older than it exists; one day spare. */
export const DELETION_LEDGER_DAYS = BACKUP_COPY_MAX_DAYS + 1;

export function deletionLedgerHorizon(now: Date): Date {
    return new Date(now.getTime() - DELETION_LEDGER_DAYS * 86_400_000);
}

export interface DeletionLedgerEvent {
    readonly kind: DeletionLedgerKind;
    readonly subjectId: string;
    readonly at: Date;
    readonly requestedAt: Date | null;
}

/** One object in the bucket. Strict: nothing else may ever be in one. */
const instant = z.string().datetime();
const RecordSchema = z
    .object({
        v: z.literal(1),
        kind: z.enum(DELETION_LEDGER_KINDS),
        id: z.string().min(1).max(200),
        at: instant,
        requestedAt: instant.optional(),
    })
    .strict()
    .refine((r) => NAMES_AN_EARLIER_ONE.includes(r.kind) === (r.requestedAt !== undefined));

export function serialiseLedgerEvent(e: DeletionLedgerEvent): string {
    return JSON.stringify(RecordSchema.parse({
        v: 1,
        kind: e.kind,
        id: e.subjectId,
        at: e.at.toISOString(),
        ...(e.requestedAt ? { requestedAt: e.requestedAt.toISOString() } : {}),
    }));
}

/** Null when the text is not one of ours. */
export function parseLedgerEvent(text: string): DeletionLedgerEvent | null {
    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch {
        return null;
    }
    const r = RecordSchema.safeParse(json);
    if (!r.success) return null;
    return {
        kind: r.data.kind,
        subjectId: r.data.id,
        at: new Date(r.data.at),
        requestedAt: r.data.requestedAt ? new Date(r.data.requestedAt) : null,
    };
}

/**
 * Deletions the database shows and the ledger table does not have.
 *
 * `$1` is the horizon. A PENDING request, and a farm deleted and not yet erased,
 * is noted whatever its age: taking it back can only be recognised from its own
 * entry. That leaves no time of its own, so it takes the row's `updatedAt`: never
 * earlier than the change, and old enough to show on readyz when the job has stopped.
 */
export const MISSING_ENTRIES_SQL = `
    SELECT e."kind", e."subjectId", e."at", e."requestedAt" FROM (
        SELECT 'ERASED' AS "kind", u."id" AS "subjectId", u."pseudonymisedAt" AS "at",
               NULL::timestamp(3) AS "requestedAt"
          FROM "User" u WHERE u."pseudonymisedAt" > $1
        UNION ALL
        SELECT 'DELETION_REQUESTED', u."id", u."deletionRequestedAt", NULL::timestamp(3)
          FROM "User" u WHERE u."deletionRequestedAt" IS NOT NULL AND u."pseudonymisedAt" IS NULL
        UNION ALL
        SELECT 'DM_RETRACTED', m."id", m."deletedAt", NULL::timestamp(3)
          FROM "DirectMessage" m WHERE m."deletedAt" > $1
        UNION ALL
        SELECT 'POST_RETRACTED', p."id", p."deletedAt", NULL::timestamp(3)
          FROM "ChannelPost" p WHERE p."deletedAt" > $1
        UNION ALL
        SELECT 'EXCHANGE_MESSAGE_RETRACTED', x."id", x."deletedAt", NULL::timestamp(3)
          FROM "ExchangeMessage" x WHERE x."deletedAt" > $1
        UNION ALL
        SELECT 'FARM_DELETED', t."id", t."deletedAt", NULL::timestamp(3)
          FROM "Tenant" t WHERE t."deletedAt" IS NOT NULL AND t."erasedAt" IS NULL
        UNION ALL
        SELECT 'FARM_ERASED', t."id", t."erasedAt", t."deletedAt"
          FROM "Tenant" t WHERE t."erasedAt" > $1
    ) e
    WHERE NOT EXISTS (
        SELECT 1 FROM "DeletionLedgerEntry" l
         WHERE l."kind" = e."kind" AND l."subjectId" = e."subjectId" AND l."at" = e."at")
    UNION ALL
    SELECT 'DELETION_CANCELLED', r."subjectId", u."updatedAt", r."at"
      FROM (SELECT DISTINCT ON (l."subjectId") l."subjectId", l."at"
              FROM "DeletionLedgerEntry" l WHERE l."kind" = 'DELETION_REQUESTED'
             ORDER BY l."subjectId", l."at" DESC) r
      JOIN "User" u ON u."id" = r."subjectId"
     WHERE u."deletionRequestedAt" IS NULL AND u."pseudonymisedAt" IS NULL
       AND NOT EXISTS (
           SELECT 1 FROM "DeletionLedgerEntry" c
            WHERE c."kind" = 'DELETION_CANCELLED' AND c."subjectId" = r."subjectId"
              AND c."requestedAt" >= r."at")
    UNION ALL
    SELECT 'FARM_RESTORED', r."subjectId", t."updatedAt", r."at"
      FROM (SELECT DISTINCT ON (l."subjectId") l."subjectId", l."at"
              FROM "DeletionLedgerEntry" l WHERE l."kind" = 'FARM_DELETED'
             ORDER BY l."subjectId", l."at" DESC) r
      JOIN "Tenant" t ON t."id" = r."subjectId"
     WHERE t."deletedAt" IS NULL
       AND NOT EXISTS (
           SELECT 1 FROM "DeletionLedgerEntry" c
            WHERE c."kind" = 'FARM_RESTORED' AND c."subjectId" = r."subjectId"
              AND c."requestedAt" >= r."at")`;

/** What a restored account needs, given everything the ledger says about it. */
export type AccountStep =
    | { readonly do: 'nothing' }
    | { readonly do: 'erase' }
    | { readonly do: 'request'; readonly at: Date }
    | { readonly do: 'cancel'; readonly requestedAt: Date };

/** What a restored farm needs. The same rule, with a farm's own words for it. */
export type FarmStep =
    | { readonly do: 'nothing' }
    | { readonly do: 'erase-farm'; readonly deletedAt: Date }
    | { readonly do: 'delete-farm'; readonly at: Date }
    | { readonly do: 'restore-farm'; readonly deletedAt: Date };

export function planFarm(
    restored: { readonly deletedAt: Date | null; readonly erasedAt: Date | null },
    events: readonly DeletionLedgerEvent[],
): FarmStep {
    if (restored.erasedAt) return { do: 'nothing' };
    const erased = events.find((e) => e.kind === 'FARM_ERASED');
    if (erased) return { do: 'erase-farm', deletedAt: erased.requestedAt! };
    const step = planPending(restored.deletedAt, events, 'FARM_DELETED');
    if (step.do === 'request') return { do: 'delete-farm', at: step.at };
    return step.do === 'cancel' ? { do: 'restore-farm', deletedAt: step.requestedAt } : step;
}

/**
 * The outcome is computed from the whole set and not by replaying it, so the
 * order the objects are read in does not matter.
 */
export function planAccount(
    restored: { readonly deletionRequestedAt: Date | null; readonly pseudonymisedAt: Date | null },
    events: readonly DeletionLedgerEvent[],
): AccountStep {
    if (restored.pseudonymisedAt) return { do: 'nothing' };
    if (events.some((e) => e.kind === 'ERASED')) return { do: 'erase' };
    return planPending(restored.deletionRequestedAt, events, 'DELETION_REQUESTED');
}

/** A deletion that can still be taken back: the latest one, unless it was. */
function planPending(
    pending: Date | null,
    events: readonly DeletionLedgerEvent[],
    asked: 'DELETION_REQUESTED' | 'FARM_DELETED',
): Exclude<AccountStep, { do: 'erase' }> {
    const latest = (dates: readonly (Date | null)[]): number =>
        Math.max(0, ...dates.map((d) => d?.getTime() ?? 0));
    const had = latest([pending]);
    const requested = latest([
        pending,
        ...events.filter((e) => e.kind === asked).map((e) => e.at),
    ]);
    // The latest request that is known to have been withdrawn.
    const withdrawn = latest(events.map((e) => e.requestedAt));

    if (requested > withdrawn) {
        return requested === had ? { do: 'nothing' } : { do: 'request', at: new Date(requested) };
    }
    return had === 0 ? { do: 'nothing' } : { do: 'cancel', requestedAt: new Date(withdrawn) };
}
