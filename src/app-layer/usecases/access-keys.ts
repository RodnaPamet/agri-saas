/**
 * Access keys (#3463, owner 2026-12-08): what lets a NEW account in.
 *
 * Every Prisma query for keys lives here — routes only verify, parse and shape
 * (the layer rule `tests/unit/no-direct-prisma.test.ts` enforces).
 *
 * Owner rulings: only new accounts are asked (existing ones were backfilled by
 * the migration, invitees are let in by `finalizeInviteRedemption`); one
 * person per key; generated, listed and revoked by the platform superuser; no
 * expiry, revocable.
 */
import { prisma } from '@/lib/prisma';
import { appendPlatformAuditEntry } from '@/lib/audit/platform-audit-writer';
import { generateAccessKeyCode } from '@/lib/access-keys/code';
import { logger } from '@/lib/observability/logger';
import { sanitizePlainText } from '@/lib/security/sanitize';

/** The most keys one press of «Създай» makes. */
export const ACCESS_KEY_BATCH_MAX = 100;
/** The longest note, in characters. */
export const ACCESS_KEY_NOTE_MAX = 200;

export interface AccessKeyRow {
    id: string;
    code: string;
    note: string | null;
    createdAt: string;
    /** Spent: when, and by whom (email). `usedByEmail` is null once that account is deleted. */
    usedAt: string | null;
    usedByEmail: string | null;
    revokedAt: string | null;
}

const ROW_SELECT = {
    id: true,
    code: true,
    note: true,
    createdAt: true,
    usedAt: true,
    revokedAt: true,
    usedBy: { select: { email: true } },
} as const;

function toRow(k: {
    id: string;
    code: string;
    note: string | null;
    createdAt: Date;
    usedAt: Date | null;
    revokedAt: Date | null;
    usedBy: { email: string | null } | null;
}): AccessKeyRow {
    return {
        id: k.id,
        code: k.code,
        note: k.note,
        createdAt: k.createdAt.toISOString(),
        usedAt: k.usedAt?.toISOString() ?? null,
        usedByEmail: k.usedBy?.email ?? null,
        revokedAt: k.revokedAt?.toISOString() ?? null,
    };
}

/** Every key, newest first. A list the owner keeps by hand stays small. */
export async function listAccessKeys(): Promise<AccessKeyRow[]> {
    const keys = await prisma.accessKey.findMany({
        orderBy: [{ createdAt: 'desc' }, { code: 'asc' }],
        select: ROW_SELECT,
        take: 2000,
    });
    return keys.map(toRow);
}

/**
 * Make `count` fresh keys carrying one note. A code that collides with an
 * existing one (one in ~10^11 per pair) is simply drawn again.
 */
export async function generateAccessKeys(input: {
    count: number;
    note?: string | null;
    actorUserId: string;
}): Promise<AccessKeyRow[]> {
    const count = Math.max(1, Math.min(ACCESS_KEY_BATCH_MAX, Math.floor(input.count)));
    const note = input.note ? sanitizePlainText(input.note).trim().slice(0, ACCESS_KEY_NOTE_MAX) || null : null;

    // Drawn, written, and drawn again only for any that collided.
    const codes: string[] = [];
    let draws = 0;
    // At most five rounds, and a second only on a collision (~1 in 10^11 a
    // pair): one write and one read per round, not per key.
    while (codes.length < count && draws < 5) { // guardrail-allow: n+1
        draws += 1;
        const batch = Array.from({ length: count - codes.length }, generateAccessKeyCode);
        await prisma.accessKey.createMany({
            data: batch.map((code) => ({ code, note, createdById: input.actorUserId })),
            skipDuplicates: true,
        });
        const stored = await prisma.accessKey.findMany({
            where: { code: { in: batch }, createdById: input.actorUserId, usedAt: null },
            select: { code: true },
        });
        codes.push(...stored.map((r) => r.code).filter((c) => !codes.includes(c)));
    }
    const rows = await prisma.accessKey.findMany({
        where: { code: { in: codes } },
        orderBy: { code: 'asc' },
        select: ROW_SELECT,
    });
    const made = rows.map(toRow);

    logger.info('access-keys.generated', { component: 'access-keys', count: made.length });
    await appendPlatformAuditEntry({
        scope: 'access-keys',
        action: 'ACCESS_KEYS_GENERATED',
        actorType: 'USER',
        actorUserId: input.actorUserId,
        // The ids, never the codes: the chain is read by anyone with platform
        // access, and a code in it would be a key anyone there could spend.
        detailsJson: { count: made.length, ids: made.map((k) => k.id), hasNote: note != null },
    });
    return made;
}

/**
 * Revoke a key that has not been spent. A spent key is left as it is:
 * revoking it would change nothing — the account it let in stays in — and a
 * list showing it «отменен» would say otherwise.
 */
export async function revokeAccessKey(input: {
    id: string;
    actorUserId: string;
}): Promise<'revoked' | 'already' | 'spent' | 'not_found'> {
    const result = await prisma.accessKey.updateMany({
        where: { id: input.id, usedAt: null, revokedAt: null },
        data: { revokedAt: new Date() },
    });
    if (result.count !== 1) {
        const key = await prisma.accessKey.findUnique({
            where: { id: input.id },
            select: { usedAt: true, revokedAt: true },
        });
        if (!key) return 'not_found';
        return key.revokedAt ? 'already' : 'spent';
    }
    logger.info('access-keys.revoked', { component: 'access-keys', id: input.id });
    await appendPlatformAuditEntry({
        scope: 'access-keys',
        action: 'ACCESS_KEY_REVOKED',
        actorType: 'USER',
        actorUserId: input.actorUserId,
        detailsJson: { id: input.id },
    });
    return 'revoked';
}

/**
 * Spend a key for this account. Atomic: two people typing the same key at
 * once, one gets in. An account already let in spends nothing.
 *
 * `invalid` covers unknown, spent and revoked alike — the person can do the
 * same thing about each (ask for another key), and telling them apart would
 * tell a guesser which codes exist.
 */
export async function redeemAccessKey(input: {
    userId: string;
    code: string;
}): Promise<'granted' | 'already' | 'invalid'> {
    try {
        return await spendInTransaction(input);
    } catch (err) {
        // The same account spending two keys at once: `usedById` is unique, so
        // the second write fails — and the first already let them in.
        if ((err as { code?: string })?.code === 'P2002') return 'already';
        throw err;
    }
}

async function spendInTransaction(input: {
    userId: string;
    code: string;
}): Promise<'granted' | 'already' | 'invalid'> {
    return prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
            where: { id: input.userId },
            select: { accessGrantedAt: true },
        });
        if (!user) return 'invalid' as const;
        if (user.accessGrantedAt) return 'already' as const;

        const now = new Date();
        const spent = await tx.accessKey.updateMany({
            where: { code: input.code, usedAt: null, revokedAt: null },
            data: { usedAt: now, usedById: input.userId },
        });
        if (spent.count !== 1) return 'invalid' as const;

        await tx.user.update({ where: { id: input.userId }, data: { accessGrantedAt: now } });
        return 'granted' as const;
    });
}
