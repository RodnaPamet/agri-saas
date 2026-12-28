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
 * What that cannot see: a request made AND withdrawn between two runs, or before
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
] as const;

export type DeletionLedgerKind = (typeof DELETION_LEDGER_KINDS)[number];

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
    .refine((r) => (r.kind === 'DELETION_CANCELLED') === (r.requestedAt !== undefined));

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
 * `$1` is the horizon. A PENDING request is noted whatever its
 * age: its cancellation can only be recognised from its own entry. A cancellation leaves no
 * time of its own, so it takes the account's `updatedAt`: never earlier than the
 * cancellation, and old enough to show on readyz when the job has stopped.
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
              AND c."requestedAt" >= r."at")`;

/** What a restored account needs, given everything the ledger says about it. */
export type AccountStep =
    | { readonly do: 'nothing' }
    | { readonly do: 'erase' }
    | { readonly do: 'request'; readonly at: Date }
    | { readonly do: 'cancel'; readonly requestedAt: Date };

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

    const latest = (dates: readonly (Date | null)[]): number =>
        Math.max(0, ...dates.map((d) => d?.getTime() ?? 0));
    const had = latest([restored.deletionRequestedAt]);
    const requested = latest([
        restored.deletionRequestedAt,
        ...events.filter((e) => e.kind === 'DELETION_REQUESTED').map((e) => e.at),
    ]);
    // The latest request that is known to have been withdrawn.
    const withdrawn = latest(events.map((e) => e.requestedAt));

    if (requested > withdrawn) {
        return requested === had ? { do: 'nothing' } : { do: 'request', at: new Date(requested) };
    }
    return had === 0 ? { do: 'nothing' } : { do: 'cancel', requestedAt: new Date(withdrawn) };
}
