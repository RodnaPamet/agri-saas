/**
 * P10.5 (#1201) — referrals against a real database.
 *
 * The properties, each with the control that makes it mean something:
 *
 *   · the code is ONE per person and stable — a link already forwarded to a
 *     Viber group must keep working;
 *   · an open counts only on a LIVE code (exists, owner's flag on);
 *   · attribution happens only at a person's FIRST farm, never for their own
 *     code, never twice — and the inviter learns a COUNT;
 *   · a referral GRANTS NOTHING: attributing writes no `TenantMembership`, no
 *     `AccessKey` and does not touch `User.accessGrantedAt` (OD28);
 *   · erasure and export follow the registry for both tables.
 */
const flagOn = jest.fn(async (_key: string, _userId: string | null) => true);
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (key: string, userId: string | null) => flagOn(key, userId),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import {
    attributeReferral,
    ensureOwnReferral,
    readOwnReferral,
    recordReferralOpen,
    resolveLiveReferral,
} from '@/app-layer/usecases/referrals';
import { eraseAccount } from '@/app-layer/usecases/account-erasure';
import { exportPersonalData } from '@/app-layer/usecases/personal-data-export';
import { encryptField, hashForLookup } from '@/lib/security/encryption';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const describeIfDb = DB_AVAILABLE ? describe : describe.skip;

describeIfDb('P10.5 referrals', () => {
    const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
    const users: string[] = [];

    /** A real `User` row, for the erasure and export cases. */
    async function aUser(label: string): Promise<string> {
        const id = `u-p105-${label}-${randomUUID()}`;
        const email = `p105-${label}-${randomUUID()}@example.test`;
        await db.$executeRawUnsafe(
            `INSERT INTO "User"("id","emailEncrypted","emailHash","updatedAt","uiLanguage")
             VALUES ($1,$2,$3,NOW(),'bg')`,
            id, encryptField(email), hashForLookup(email),
        );
        users.push(id);
        return id;
    }

    /** A person id with no `User` row — the referral tables carry no FK. */
    function anId(label: string): string {
        const id = `u-p105-${label}-${randomUUID()}`;
        users.push(id);
        return id;
    }

    beforeEach(() => flagOn.mockReset().mockResolvedValue(true));

    afterAll(async () => {
        await db.referralCode.deleteMany({ where: { userId: { in: users } } });
        await db.referralAttribution.deleteMany({ where: { inviteeUserId: { in: users } } });
        await db.user.deleteMany({ where: { id: { in: users } } }).catch(() => undefined);
        await db.$disconnect();
    });

    it('mints one code per person, and asking again returns the same one', async () => {
        const inviter = anId('stable');
        expect((await readOwnReferral({ userId: inviter })).code).toBeNull();

        const first = await ensureOwnReferral({ userId: inviter });
        const again = await ensureOwnReferral({ userId: inviter });
        expect(first.code).toMatch(/^[a-z2-9]{10}$/);
        expect(again.code).toBe(first.code);
        expect(first.url).toMatch(new RegExp(`/r/${first.code}$`));
        expect(await db.referralCode.count({ where: { userId: inviter } })).toBe(1);

        // The control: a second person gets a DIFFERENT code.
        const other = await ensureOwnReferral({ userId: anId('other') });
        expect(other.code).not.toBe(first.code);
    });

    it('counts an open only on a live code', async () => {
        const inviter = anId('opens');
        const { code } = await ensureOwnReferral({ userId: inviter });

        await recordReferralOpen(code);
        await recordReferralOpen(code!.toUpperCase());
        await recordReferralOpen('zzzzzzzzzz'); // well-formed, unknown
        await recordReferralOpen('../admin'); // malformed
        expect((await readOwnReferral({ userId: inviter })).opened).toBe(2);

        // Owner's flag off: the link is dead, and a dead link counts nothing.
        flagOn.mockImplementation(async (_key, userId) => userId !== inviter);
        await recordReferralOpen(code);
        expect(await resolveLiveReferral(code)).toBeNull();
        expect((await readOwnReferral({ userId: inviter })).opened).toBe(2);
        // The flag is resolved for the OWNER, never for the anonymous visitor.
        expect(flagOn).toHaveBeenCalledWith('social.referrals', inviter);
    });

    it('attributes a FIRST farm once, and never your own code or a second farm', async () => {
        const inviter = anId('attr');
        const { code } = await ensureOwnReferral({ userId: inviter });
        const invitee = anId('invitee');

        expect(await attributeReferral({ inviteeUserId: invitee, rawCode: code, hadFarmBefore: false }))
            .toBe('attributed');
        expect(await attributeReferral({ inviteeUserId: invitee, rawCode: code, hadFarmBefore: false }))
            .toBe('already_attributed');
        expect(await attributeReferral({ inviteeUserId: inviter, rawCode: code, hadFarmBefore: false }))
            .toBe('own_code');
        expect(await attributeReferral({ inviteeUserId: anId('second-farm'), rawCode: code, hadFarmBefore: true }))
            .toBe('had_farm');
        expect(await attributeReferral({ inviteeUserId: anId('nocode'), rawCode: null, hadFarmBefore: false }))
            .toBe('no_code');
        expect(await attributeReferral({ inviteeUserId: anId('unknown'), rawCode: 'zzzzzzzzzz', hadFarmBefore: false }))
            .toBe('unknown_code');

        // The inviter learns one number.
        const view = await readOwnReferral({ userId: inviter });
        expect(view.registered).toBe(1);
        expect(Object.keys(view).sort()).toEqual(['code', 'opened', 'registered', 'url']);
    });

    it('grants NOTHING: no membership, no access key, no access grant (OD28)', async () => {
        const inviter = await aUser('grant-inviter');
        const invitee = await aUser('grant-invitee');
        const { code } = await ensureOwnReferral({ userId: inviter });

        const before = {
            memberships: await db.tenantMembership.count({ where: { userId: { in: [inviter, invitee] } } }),
            keys: await db.accessKey.count(),
        };
        expect(await attributeReferral({ inviteeUserId: invitee, rawCode: code, hadFarmBefore: false }))
            .toBe('attributed');

        expect(await db.tenantMembership.count({ where: { userId: { in: [inviter, invitee] } } }))
            .toBe(before.memberships);
        expect(await db.accessKey.count()).toBe(before.keys);
        const row = await db.user.findUnique({ where: { id: invitee }, select: { accessGrantedAt: true } });
        expect(row?.accessGrantedAt).toBeNull();
    });

    it('exports the code to its owner and the bare date to the invitee — never the inviter', async () => {
        const inviter = await aUser('export-inviter');
        const invitee = await aUser('export-invitee');
        const { code } = await ensureOwnReferral({ userId: inviter });
        await attributeReferral({ inviteeUserId: invitee, rawCode: code, hadFarmBefore: false });

        const mine = await exportPersonalData(inviter);
        expect(mine.referralCode.rows).toHaveLength(1);
        expect(mine.referralCode.rows[0]).toMatchObject({ code });
        expect(mine.referredRegistration.rows).toHaveLength(0);

        const theirs = await exportPersonalData(invitee);
        expect(theirs.referralCode.rows).toHaveLength(0);
        expect(theirs.referredRegistration.rows).toHaveLength(1);
        const serialised = JSON.stringify(theirs.referredRegistration.rows);
        expect(serialised).not.toContain(code!);
        expect(serialised).not.toContain(inviter);
        expect(Object.keys(theirs.referredRegistration.rows[0]!).sort()).toEqual(['createdAt', 'id']);
    });

    it('erasure removes the code (killing the link) and the invitee’s attribution', async () => {
        const inviter = await aUser('erase-inviter');
        const invitee = await aUser('erase-invitee');
        const { code } = await ensureOwnReferral({ userId: inviter });
        await attributeReferral({ inviteeUserId: invitee, rawCode: code, hadFarmBefore: false });

        await eraseAccount(invitee);
        expect(await db.referralAttribution.count({ where: { inviteeUserId: invitee } })).toBe(0);
        // The control: the inviter's code survives the INVITEE's erasure.
        expect((await readOwnReferral({ userId: inviter })).registered).toBe(0);
        expect(await resolveLiveReferral(code)).not.toBeNull();

        await eraseAccount(inviter);
        expect(await db.referralCode.count({ where: { userId: inviter } })).toBe(0);
        expect(await resolveLiveReferral(code)).toBeNull();
    });
});
