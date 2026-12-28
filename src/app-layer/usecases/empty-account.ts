/**
 * Does this account hold anything (#3741)?
 *
 * A person who signed in with «Hide My Email» has a second account nobody
 * meant to make. It may be closed, and its sign-in moved, only when there is
 * nothing in it to lose. So the question is asked of EVERY column that can name
 * a person, read from the registry erasure and export are driven by, and a
 * table added tomorrow counts as content until somebody lists it below. The
 * wrong answer in that direction is a refusal; in the other it is lost work.
 */
import { Prisma } from '@prisma/client';

import type { PrismaTx } from '@/lib/db-context';
import {
    OTHER_PERSON_REFERENCES,
    PERSONAL_DATA_REGISTRY,
    TENANT_SCOPED_PERSONAL_DATA,
} from '@/lib/privacy/personal-data-registry';

/** What every account has merely by having been signed in to. */
export const NOT_CONTENT: Readonly<Record<string, string>> = {
    'Account.userId': 'A way in, not content: the row being moved is one of these.',
    'AuthSession.userId': 'A sign-in.',
    'UserSession.userId': 'A sign-in.',
    'NativeRefreshToken.userId': 'A sign-in.',
    'NativeAuthCode.userId': 'A sign-in.',
    'PasskeyCredential.userId': 'A way in, not content.',
    'PasskeyChallenge.userId': 'A way in being added.',
    'PasswordResetToken.userId': 'A way in being replaced.',
    'AppleLinkRevocation.userId': 'A way in being ended.',
    'SignInLinkAttempt.userId': 'A way in being added.',
    'FeatureFlagCohortMember.userId': 'Written by the operator, not by the person.',
    'PlatformAuditLog.actorUserId': 'The record that the person did something, kept whatever happens to the account.',
    'AccessKey.usedById': 'The key that let the account in. It stays spent.',
};

/** `[model, column]` of every place a person can be named. */
export function personColumns(): Array<readonly [model: string, column: string]> {
    const fromRegistry = [...PERSONAL_DATA_REGISTRY, ...TENANT_SCOPED_PERSONAL_DATA].flatMap((entry) =>
        entry.columns.map((column) => `${entry.model}.${column}`),
    );
    // `createdById`, `reviewerId` and the like: ids the registry lists apart.
    const otherIds = Object.entries(OTHER_PERSON_REFERENCES)
        .filter(([key, ref]) => key.endsWith('Id') && ref.decision !== 'NOT_A_PERSON')
        .map(([key]) => key);
    return [...new Set([...fromRegistry, ...otherIds])].map((key) => {
        const [model, column] = key.split('.');
        return [model, column] as const;
    });
}

/** The columns whose rows make an account NOT empty. */
export function contentColumns(): Array<readonly [model: string, column: string]> {
    return personColumns().filter(([model, column]) => !(`${model}.${column}` in NOT_CONTENT));
}

/** The one thing a person can put on the `User` row that others see. */
const OWN_PHOTO_PREFIX = '/api/account/avatar/';

/**
 * True when nothing in the product belongs to or names this person. One
 * statement, so it is one snapshot; run it with the `User` row locked.
 */
export async function isAccountEmpty(tx: PrismaTx, userId: string): Promise<boolean> {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { image: true } });
    if (!user || user.image?.startsWith(OWN_PHOTO_PREFIX)) return false;

    // Identifiers come from the registry above, never from a request.
    const probes = contentColumns().map(
        ([model, column]) =>
            Prisma.sql`EXISTS (SELECT 1 FROM ${Prisma.raw(`"${model}"`)} WHERE ${Prisma.raw(`"${column}"`)} = ${userId})`,
    );
    const [row] = await tx.$queryRaw<Array<{ has: boolean }>>`SELECT (${Prisma.join(probes, ' OR ')}) AS "has"`;
    return row?.has === false;
}

/**
 * Is a farm or an organization waiting for this account's address? Asked apart
 * from `isAccountEmpty`: an invitation names an address, not a person.
 */
export async function hasPendingInvitation(tx: PrismaTx, userId: string): Promise<boolean> {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!user?.email) return false;
    const pending = (table: 'TenantInvite' | 'OrgInvite') => Prisma.sql`EXISTS (
        SELECT 1 FROM ${Prisma.raw(`"${table}"`)}
        WHERE lower("email") = lower(${user.email})
          AND "acceptedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" > ${new Date()})`;
    const [row] = await tx.$queryRaw<Array<{ waiting: boolean }>>`
        SELECT (${pending('TenantInvite')} OR ${pending('OrgInvite')}) AS "waiting"`;
    return row?.waiting !== false;
}
