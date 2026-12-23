/**
 * Erasure: the fourth screening round (2026-12-22).
 *
 *   4. The person's preferences return to their schema defaults with the
 *      tombstone, because the privacy notice says preferences are deleted.
 *   5. An address the server cannot decrypt stops the erasure: it is the only
 *      key for the outbox, invitation and code rows, and a ciphertext matches
 *      none of them, so finishing would leave those rows behind. The account
 *      stays un-erased for the sweep to retry.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { eraseDue } from '../helpers/erase-due';

// A bare client: no encryption extension, so the stored values are what this
// file writes, and a value can be made undecryptable on purpose.
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `esr4-${randomUUID().slice(0, 8)}`;
const users: string[] = [];

async function mkUser(label: string, data: Record<string, unknown> = {}) {
    const email = `${T}-${label}@ag.test`;
    const id = (await db.user.create({ data: { email, emailHash: hashForLookup(email), ...data } })).id;
    users.push(id);
    return id;
}

describeFn('erasure, fourth screening round', () => {
    afterAll(async () => {
        await db.user.deleteMany({ where: { id: { in: users } } });
        await db.$disconnect();
    });

    it('resets every preference column to its default', async () => {
        const id = await mkUser('prefs', {
            uiLanguage: 'en',
            bottomTabOrder: ['/exchange', '/journal'],
            newsTagPreferences: { follow: ['wheat'] },
            channelDigestOptIn: true,
            channelDigestSentOn: new Date('2026-12-01'),
            epordReminderEnabled: false,
            navTrialLayout: 'HUBS',
            isPrivateRelay: true,
        });

        expect((await eraseDue(id)).applied).toBe(true);

        expect(await db.user.findUnique({
            where: { id },
            select: {
                uiLanguage: true, bottomTabOrder: true, newsTagPreferences: true,
                channelDigestOptIn: true, channelDigestSentOn: true, epordReminderEnabled: true,
                navTrialLayout: true, isPrivateRelay: true,
            },
        })).toEqual({
            uiLanguage: 'bg', bottomTabOrder: null, newsTagPreferences: null,
            channelDigestOptIn: false, channelDigestSentOn: null, epordReminderEnabled: true,
            navTrialLayout: null, isPrivateRelay: null,
        });
    });

    it('refuses to finish when the stored address cannot be decrypted', async () => {
        const id = await mkUser('undecryptable');
        // An envelope no key opens: the read hands it back as ciphertext.
        await db.$executeRaw`UPDATE "User" SET "emailEncrypted" = ${'v1:not-a-real-envelope'} WHERE "id" = ${id}`;

        await expect(eraseDue(id)).rejects.toThrow(/could not be decrypted/);

        // Rolled back whole: not erased, still asked for, so the sweep retries.
        const row = await db.user.findUnique({
            where: { id },
            select: { pseudonymisedAt: true, deletionRequestedAt: true },
        });
        expect(row?.pseudonymisedAt).toBeNull();
        expect(row?.deletionRequestedAt).not.toBeNull();
    });

    it('control: a readable address erases normally', async () => {
        const id = await mkUser('readable');
        expect((await eraseDue(id)).applied).toBe(true);
    });
});
