/**
 * An OAuth sign-in leaves no provider token in the database.
 *
 * The write goes through the app's extended client, as the NextAuth adapter's
 * does; the row is read back with a BARE client, because the extended one
 * decrypts on read and could not tell "not stored" from "stored encrypted".
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';

import { prisma } from '@/lib/prisma';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const bare = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const EMPTY = {
    access_token: null, refresh_token: null, id_token: null,
    accessTokenEncrypted: null, refreshTokenEncrypted: null,
};
const columns = {
    access_token: true, refresh_token: true, id_token: true,
    accessTokenEncrypted: true, refreshTokenEncrypted: true,
} as const;

describeFn('Account rows hold no provider token', () => {
    let userId: string;
    beforeAll(async () => {
        const user = await prisma.user.create({
            data: { email: `acct-${randomUUID()}@example.test` }, select: { id: true },
        });
        userId = user.id;
    });
    afterAll(async () => {
        await bare.account.deleteMany({ where: { userId } });
        await bare.user.deleteMany({ where: { id: userId } });
        await bare.$disconnect();
    });

    const account = () => ({
        userId, type: 'oauth', provider: 'google', providerAccountId: randomUUID(),
        access_token: 'a-value', refresh_token: 'r-value', id_token: 'i-value',
        scope: 'openid email', expires_at: 1,
    });

    it('nulls the tokens on create and keeps the link itself', async () => {
        const data = account();
        const { id } = await prisma.account.create({ data, select: { id: true } });

        expect(await bare.account.findUniqueOrThrow({ where: { id }, select: columns })).toEqual(EMPTY);
        // Control: the rest of the row was written.
        expect(await bare.account.findUniqueOrThrow({
            where: { id }, select: { provider: true, providerAccountId: true, scope: true },
        })).toEqual({ provider: 'google', providerAccountId: data.providerAccountId, scope: 'openid email' });
        // And the caller's object is untouched: the sign-in callbacks read it next.
        expect(data.access_token).toBe('a-value');
    });

    it('an update or an upsert clears what an older row still holds', async () => {
        const make = () => bare.account.create({
            data: { ...account(), accessTokenEncrypted: 'v1:old', refreshTokenEncrypted: 'v1:old' },
            select: { id: true } });
        const updated = await make();
        const upserted = await make();
        await prisma.account.update({
            where: { id: updated.id },
            data: { access_token: 'n', refresh_token: 'n', id_token: 'n' },
        });
        const update = { access_token: 'n', refresh_token: 'n', id_token: 'n' };
        await prisma.account.upsert({ where: { id: upserted.id }, create: account(), update });
        for (const { id } of [updated, upserted]) {
            const row = await bare.account.findUniqueOrThrow({ where: { id }, select: columns });
            expect(row).toEqual(EMPTY);
        }
    });

    it('createMany stores none either', async () => {
        const data = [account(), account()];
        await prisma.account.createMany({ data });
        const rows = await bare.account.findMany({
            where: { providerAccountId: { in: data.map((d) => d.providerAccountId) } }, select: columns,
        });
        expect(rows).toEqual([EMPTY, EMPTY]);
    });

    it('the migration clears older rows, keeps the link, and finds nothing the second time', async () => {
        const sql = readFileSync(join(
            __dirname, '../../prisma/migrations/20261223090000_clear_account_provider_tokens/migration.sql',
        ), 'utf8');
        // One row per column, each holding ONLY that column: a WHERE that
        // forgot one would leave exactly that row behind.
        const data = Object.keys(EMPTY).map((column) => ({
            ...account(), access_token: null, refresh_token: null, id_token: null, [column]: 'old-value',
        }));
        await bare.account.createMany({ data });
        const read = () => bare.account.findMany({
            where: { providerAccountId: { in: data.map((d) => d.providerAccountId) } },
            select: { ...columns, provider: true, scope: true },
        });
        // Control: the rows really held something.
        expect((await read()).filter((r) => Object.keys(EMPTY).some((c) => r[c as keyof typeof r]))).toHaveLength(5);

        expect(await bare.$executeRawUnsafe(sql)).toBeGreaterThanOrEqual(5);
        expect(await read()).toEqual(data.map(() => ({ ...EMPTY, provider: 'google', scope: 'openid email' })));
        expect(await bare.$executeRawUnsafe(sql)).toBe(0);
    });
});
