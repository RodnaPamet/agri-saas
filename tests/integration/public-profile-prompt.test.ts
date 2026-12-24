/**
 * The publish prompt's visibility rule, against a real database — #2782.
 *
 * Owner ruling 2026-12-20: every new farm is asked ONCE. So the rule's three
 * exits are asserted on rows the product's own operations wrote: a decline
 * (from the wizard or the card — one column), a publish, and a caller who
 * could not act on the prompt. And the decline is PER FARM: the control is a
 * second farm in the same database that must still be asked, which is the
 * difference between "dismissed for this farm" and "dismissed for everyone".
 *
 * `isFeatureEnabled` is stubbed ON: the flag table is the operator's, and
 * the off case is asserted beside it rather than depending on a seeded row.
 */
const flagOn = jest.fn(async () => true);
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (...a: unknown[]) => flagOn(...(a as [])),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import {
    dismissPublicProfilePrompt,
    shouldPromptPublicProfile,
} from '@/app-layer/usecases/public-profile-prompt';
import {
    claimFarmBrandHandle,
    recordFarmBrandConsent,
    setFarmBrandPublication,
    updateFarmBrand,
} from '@/app-layer/usecases/public-farm-profile';
import { CONSENT_TEXT_VERSION } from '@/lib/public-profile/consent';
import { giveFarmAnOwner } from '../helpers/farm-owner';
import { makeRequestContext } from '../helpers/make-context';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const describeIfDb = DB_AVAILABLE ? describe : describe.skip;

describeIfDb('the «publish your farm» prompt (#2782)', () => {
    const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
    const tenants: string[] = [];
    const handles: string[] = [];

    afterAll(async () => {
        await db.publicFarmProfile.deleteMany({ where: { handle: { in: handles } } });
        await db.farmBrand.deleteMany({ where: { tenantId: { in: tenants } } });
        await db.tenantOnboarding.deleteMany({ where: { tenantId: { in: tenants } } });
        await db.$disconnect();
    });

    beforeEach(() => flagOn.mockReset().mockResolvedValue(true));

    async function aFarm(role: 'OWNER' | 'ADMIN' | 'READER' = 'OWNER') {
        const tenantId = `ppp-${randomUUID().slice(0, 8)}`;
        tenants.push(tenantId);
        await db.tenant.create({ data: { id: tenantId, name: 'Победа', slug: tenantId } });
        await giveFarmAnOwner(db, tenantId);
        return makeRequestContext(role, { tenantId, userId: `u-${randomUUID()}` });
    }

    it('asks a new farm’s owner', async () => {
        expect(await shouldPromptPublicProfile(await aFarm())).toBe(true);
    });

    it('does not ask while the public-profile flag is off', async () => {
        const ctx = await aFarm();
        flagOn.mockResolvedValue(false);
        expect(await shouldPromptPublicProfile(ctx)).toBe(false);
    });

    it('does not ask a member who cannot publish', async () => {
        expect(await shouldPromptPublicProfile(await aFarm('READER'))).toBe(false);
    });

    it('a decline ends it for THAT farm only — and keeps the first answer', async () => {
        const declined = await aFarm();
        const other = await aFarm();

        const first = await dismissPublicProfilePrompt(declined);
        expect(await shouldPromptPublicProfile(declined)).toBe(false);
        // The control: a decline is per farm, not a global switch.
        expect(await shouldPromptPublicProfile(other)).toBe(true);

        const second = await dismissPublicProfilePrompt(declined);
        expect(second.dismissedAt.getTime()).toBe(first.dismissedAt.getTime());

        const row = await db.tenantOnboarding.findUnique({ where: { tenantId: declined.tenantId } });
        expect(row?.publicProfilePromptDismissedAt).not.toBeNull();
    });

    it('a reader cannot decline on the farm’s behalf', async () => {
        const ctx = await aFarm('READER');
        await expect(dismissPublicProfilePrompt(ctx)).rejects.toMatchObject({
            code: 'ADMIN_FORBIDDEN_FOR_ROLE',
        });
    });

    it('publishing ends it, through the editor’s own operations', async () => {
        const ctx = await aFarm();
        const handle = `p${randomUUID().slice(0, 8).replace(/-/g, '')}`;
        handles.push(handle);
        await updateFarmBrand(ctx, { displayName: 'Стопанство Победа' });
        // A draft alone is not a publication — still asked.
        expect(await shouldPromptPublicProfile(ctx)).toBe(true);

        await claimFarmBrandHandle(ctx, handle);
        await recordFarmBrandConsent(ctx, { textVersion: CONSENT_TEXT_VERSION });
        await setFarmBrandPublication(ctx, true);
        expect(await shouldPromptPublicProfile(ctx)).toBe(false);
    });
});
