/**
 * A credential minted before an erasure is refused after it (2026-12-22).
 *
 * The `User` row survives erasure on purpose (Art 17(3)(b)), so anything still
 * pointing at it must be refused by something other than the row's absence.
 * Two layers, each tested alone:
 *
 *  1. The session ROW. Erasure revokes and keeps every session rather than
 *     deleting it, because the session check reads a missing row as "not
 *     revoked" and the native bearer path never compares `sessionVersion`.
 *     So a session revoked BEFORE the erasure and one still live AT it must
 *     both read as revoked afterwards.
 *  2. The account. `isAccountSuspended` — the choke point cookie and bearer
 *     both pass through — refuses an erased account outright.
 *
 * Plus the native refresh token: deleted, and a missing row is refused.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { eraseAccount } from '@/app-layer/usecases/account-erasure';
import { isAccountSuspended } from '@/lib/auth/suspension';
import { verifyAndTouchSession } from '@/lib/security/session-tracker';
import { rotateRefreshToken } from '@/lib/auth/native/refresh-tokens';
import { encryptField, hashForLookup } from '@/lib/security/encryption';
import { createHash } from 'crypto';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SFX = randomUUID().slice(0, 8);
const userId = `u-erc-${SFX}`;
const tenantId = `t-erc-${SFX}`;
const DAY = 86_400_000;

describeFn('a credential minted before erasure is refused after it', () => {
    const revokedBefore = `sess-revoked-${SFX}`;
    const liveAtErasure = `sess-live-${SFX}`;
    const rawRefresh = `refresh-${SFX}`;

    beforeAll(async () => {
        const email = `erc-${SFX}@example.test`;
        await db.$executeRawUnsafe(
            `INSERT INTO "Tenant"("id","name","slug","updatedAt") VALUES ($1,'Farm',$2,NOW())`,
            tenantId, `erc-${SFX}`,
        );
        await db.$executeRawUnsafe(
            `INSERT INTO "User"("id","emailEncrypted","emailHash","updatedAt") VALUES ($1,$2,$3,NOW())`,
            userId, encryptField(email), hashForLookup(email),
        );
        await db.userSession.create({
            data: { sessionId: revokedBefore, userId, tenantId, expiresAt: new Date(Date.now() + DAY),
                revokedAt: new Date(Date.now() - 60_000), revokedReason: 'user:revoked' },
        });
        const live = await db.userSession.create({
            data: { sessionId: liveAtErasure, userId, tenantId, expiresAt: new Date(Date.now() + DAY) },
        });
        await db.nativeRefreshToken.create({
            data: {
                tokenHash: createHash('sha256').update(rawRefresh).digest('hex'),
                userSessionId: live.id, userId, tenantId, familyId: `fam-${SFX}`,
                expiresAt: new Date(Date.now() + DAY),
            },
        });
    });

    afterAll(async () => {
        if (DB_AVAILABLE) {
            await db.$executeRawUnsafe(`DELETE FROM "NativeRefreshToken" WHERE "userId" = $1`, userId);
            await db.$executeRawUnsafe(`DELETE FROM "UserSession" WHERE "userId" = $1`, userId);
        }
        await db.$disconnect();
    });

    it('before erasure: the live session and the account are accepted (control)', async () => {
        expect((await verifyAndTouchSession(liveAtErasure)).revoked).toBe(false);
        expect((await verifyAndTouchSession(revokedBefore)).revoked).toBe(true);
        expect(await isAccountSuspended(userId)).toBe(false);
    });

    it('after erasure: both sessions read revoked, the account is refused, the refresh token is unknown', async () => {
        expect((await eraseAccount(userId)).applied).toBe(true);

        expect((await verifyAndTouchSession(revokedBefore)).revoked).toBe(true);
        expect((await verifyAndTouchSession(liveAtErasure)).revoked).toBe(true);
        // The rows are KEPT (a missing row would read as not revoked) and
        // the earlier revocation keeps its own reason.
        const rows = await db.userSession.findMany({
            where: { userId }, select: { sessionId: true, revokedReason: true, ipAddress: true },
            orderBy: { sessionId: 'asc' },
        });
        expect(rows).toEqual([
            { sessionId: liveAtErasure, revokedReason: 'account:erased', ipAddress: null },
            { sessionId: revokedBefore, revokedReason: 'user:revoked', ipAddress: null },
        ]);

        expect(await isAccountSuspended(userId)).toBe(true);

        const rotated = await rotateRefreshToken(rawRefresh);
        expect(rotated.ok).toBe(false);
    });
});
