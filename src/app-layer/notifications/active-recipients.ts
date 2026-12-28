/**
 * Who may still be told about a farm's records: its ACTIVE members.
 *
 * Tasks, evidence and blocks name a person by id, and removing or
 * deactivating a member does not rewrite those ids: the record of who was
 * assigned is history the farm keeps. So the id on a row says who WAS
 * responsible, never who may still be sent the farm's content, and every
 * producer that turns such an id into mail, a bell row or a push asks here
 * first.
 *
 * One helper, because the check was missing from each producer separately.
 * It also leaves out an erased person (`User.pseudonymisedAt`): a farm's only
 * owner keeps an ACTIVE, emptied membership after an erasure (the last-OWNER
 * trigger refuses to end it), so `status` alone would still name them.
 */
import type { PrismaClient } from '@prisma/client';

/** The part of a person a notification needs. */
export interface ActiveRecipient {
    id: string;
    email: string;
    name: string | null;
    uiLanguage: string | null;
    /** Set while the account is suspended. A push is not sent then; a bell row is still written. */
    suspendedAt: Date | null;
}

type MembershipReader = Pick<PrismaClient, 'tenantMembership'>;

/** Ids per statement: a deployment-wide sweep can name many thousands. */
const CHUNK = 1000;

function key(tenantId: string, userId: string): string {
    return `${tenantId}:${userId}`;
}

/** Lookup over the (farm, person) pairs that are ACTIVE memberships. */
export interface ActiveRecipients {
    get(tenantId: string, userId: string): ActiveRecipient | undefined;
}

/**
 * Batched form, for a sweep holding rows of many farms. A person is active
 * PER FARM, so the answer is keyed on the pair: being a member of one farm in
 * the batch says nothing about another.
 */
export async function loadActiveRecipients(
    db: MembershipReader,
    pairs: ReadonlyArray<{ tenantId: string; userId: string | null | undefined }>,
): Promise<ActiveRecipients> {
    const wanted = new Set<string>();
    const userIds = new Set<string>();
    for (const p of pairs) {
        if (!p.userId) continue;
        wanted.add(key(p.tenantId, p.userId));
        userIds.add(p.userId);
    }

    const found = new Map<string, ActiveRecipient>();
    const ids = [...userIds];
    // One read per CHUNK people, not one per person.
    for (let i = 0; i < ids.length; i += CHUNK) { // guardrail-allow: n+1
        // By person alone, then matched to the wanted pairs in memory: a
        // person belongs to a handful of farms, and naming both columns would
        // need two unbounded `IN` lists in one statement.
        const rows = await db.tenantMembership.findMany({
            where: { userId: { in: ids.slice(i, i + CHUNK) }, status: 'ACTIVE', user: { pseudonymisedAt: null } },
            select: {
                tenantId: true,
                userId: true,
                user: { select: { id: true, email: true, name: true, uiLanguage: true, suspendedAt: true } },
            },
        });
        for (const r of rows) {
            const k = key(r.tenantId, r.userId);
            if (wanted.has(k)) found.set(k, r.user);
        }
    }
    return { get: (tenantId, userId) => found.get(key(tenantId, userId)) };
}

/** Single form, for a producer writing about one person in one farm. */
export async function findActiveRecipient(
    db: MembershipReader,
    tenantId: string,
    userId: string,
): Promise<ActiveRecipient | null> {
    const row = await db.tenantMembership.findFirst({
        where: { tenantId, userId, status: 'ACTIVE', user: { pseudonymisedAt: null } },
        select: { user: { select: { id: true, email: true, name: true, uiLanguage: true, suspendedAt: true } } },
    });
    return row?.user ?? null;
}
