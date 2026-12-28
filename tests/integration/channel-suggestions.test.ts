/**
 * Suggested channels, against a real database (#3858).
 *
 * The farm's crops and blocks are tenant records under row-level security and
 * the directory is person-scoped, so the seam between the two is what this
 * runs: the right farm's rows, for a person who is really in it.
 */
import { randomUUID } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import { channelKeysForFarm } from '@/app-layer/usecases/channel-suggestions';
import { joinChannel, leaveChannel, listChannels } from '@/app-layer/usecases/channels';
import type { UserContext } from '@/app-layer/types';

import { DB_AVAILABLE, DB_URL } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const RUN = randomUUID().slice(0, 8);
const GROWER = `u-sugg-grower-${RUN}`;
const FORMER = `u-sugg-former-${RUN}`;
const NORTH = { id: `t-sugg-north-${RUN}`, slug: `sugg-north-${RUN}` };
const PAPER = { id: `t-sugg-paper-${RUN}`, slug: `sugg-paper-${RUN}` };
const FOREIGN = { id: `t-sugg-foreign-${RUN}`, slug: `sugg-foreign-${RUN}` };

/** Around the middle of Dobrich oblast, and of Plovdiv oblast. */
const DOBRICH = [27.8, 43.6, 27.82, 43.62];
const PLOVDIV = [24.8, 42.18, 24.82, 42.2];

const CHANNELS = [
    ['crop:wheat', 'CROP'], ['crop:sunflower', 'CROP'], ['crop:barley', 'CROP'],
    ['crop:maize', 'CROP'], ['crop:rye', 'CROP'],
    ['oblast:BG-08', 'OBLAST'], ['oblast:BG-16', 'OBLAST'], ['oblast:BG-28', 'OBLAST'],
    ['input:diesel', 'TOPIC'], ['topic:help', 'TOPIC'],
] as const;

const ctxFor = (userId: string): UserContext => ({
    requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test`,
});

async function suggestedFor(userId: string, tenantSlug?: string): Promise<string[]> {
    const rows = await listChannels(ctxFor(userId), { tenantSlug });
    return rows.filter((r) => r.suggested).map((r) => r.key).sort();
}

describeFn('suggested channels (#3858)', () => {
    beforeAll(async () => {
        await prisma.$connect();
        for (const [key, kind] of CHANNELS) {
            await prisma.channel.upsert({
                where: { key },
                create: { key, kind, nameBg: key, nameEn: key },
                update: { archivedAt: null },
            });
        }
        for (const id of [GROWER, FORMER]) {
            await prisma.user.create({ data: { id, email: `${id}@example.test`, emailHash: `h-${id}` } });
        }
        for (const t of [NORTH, PAPER, FOREIGN]) {
            await prisma.tenant.create({ data: { ...t, name: t.slug } });
        }
        await prisma.tenantMembership.createMany({
            data: [
                { tenantId: NORTH.id, userId: GROWER, role: 'EDITOR', status: 'ACTIVE' },
                { tenantId: PAPER.id, userId: GROWER, role: 'EDITOR', status: 'ACTIVE' },
                { tenantId: NORTH.id, userId: FORMER, role: 'EDITOR', status: 'REMOVED' },
            ],
        });

        // The slug, a name typed after the backfill, a removed crop, a sample one.
        await prisma.cropType.createMany({
            data: [
                { tenantId: NORTH.id, name: 'Озима', commodityCanonical: 'wheat' },
                { tenantId: NORTH.id, name: 'Ечемик' },
                { tenantId: NORTH.id, name: 'Царевица', deletedAt: new Date() },
                { tenantId: NORTH.id, name: 'Ръж', isSampleData: true },
                { tenantId: FOREIGN.id, name: 'Царевица', commodityCanonical: 'maize' },
            ],
        });
        const block = await prisma.location.create({
            data: { tenantId: NORTH.id, name: 'Блок 1', boundsJson: DOBRICH },
            select: { id: true },
        });
        await prisma.location.create({
            data: { tenantId: NORTH.id, name: 'Пример', boundsJson: PLOVDIV, isSampleData: true },
        });
        await prisma.parcel.create({
            data: { tenantId: NORTH.id, locationId: block.id, name: 'П1', cropType: 'Слънчоглед' },
        });
        // Registered in Yambol, grows in Dobrich: the land answers.
        await prisma.farmProfile.create({ data: { tenantId: NORTH.id, oblast: 'Ямбол' } });
        // Nothing drawn: the diary cover answers.
        await prisma.farmProfile.create({ data: { tenantId: PAPER.id, oblast: 'Ямбол' } });
        await prisma.location.create({
            data: { tenantId: FOREIGN.id, name: 'Чужд', boundsJson: PLOVDIV },
        });
    });

    afterAll(async () => {
        const tenantId = { in: [NORTH.id, PAPER.id, FOREIGN.id] };
        await prisma.channelMembership.deleteMany({ where: { userId: { in: [GROWER, FORMER] } } });
        await prisma.parcel.deleteMany({ where: { tenantId } });
        await prisma.location.deleteMany({ where: { tenantId } });
        await prisma.cropType.deleteMany({ where: { tenantId } });
        await prisma.farmProfile.deleteMany({ where: { tenantId } });
        await prisma.tenantMembership.deleteMany({ where: { tenantId } });
        await prisma.tenant.deleteMany({ where: { id: tenantId } });
        await prisma.user.deleteMany({ where: { id: { in: [GROWER, FORMER] } } });
        await prisma.$disconnect();
    });

    it('names the crops the farm grows and the oblast its blocks are in, and nothing else', async () => {
        expect(await suggestedFor(GROWER, NORTH.slug)).toEqual([
            'crop:barley', 'crop:sunflower', 'crop:wheat', 'oblast:BG-08',
        ]);
    });

    it('reads one farm and never its neighbour', async () => {
        expect([...await channelKeysForFarm(FOREIGN.id)].sort()).toEqual(['crop:maize', 'oblast:BG-16']);
        expect([...await channelKeysForFarm(NORTH.id)]).not.toContain('crop:maize');
    });

    it('falls back to the oblast on the diary cover for a farm with nothing drawn', async () => {
        expect(await suggestedFor(GROWER, PAPER.slug)).toEqual(['oblast:BG-28']);
    });

    it('suggests nothing when no farm is named, and joins nobody either way', async () => {
        expect(await suggestedFor(GROWER)).toEqual([]);
        await suggestedFor(GROWER, NORTH.slug);
        expect(await prisma.channelMembership.count({ where: { userId: GROWER } })).toBe(0);
    });

    it('stops suggesting a channel once it is joined', async () => {
        const rows = await listChannels(ctxFor(GROWER), { tenantSlug: NORTH.slug });
        const wheat = rows.find((r) => r.key === 'crop:wheat')!;
        await joinChannel(ctxFor(GROWER), wheat.id);
        expect(await suggestedFor(GROWER, NORTH.slug)).toEqual([
            'crop:barley', 'crop:sunflower', 'oblast:BG-08',
        ]);
        await leaveChannel(ctxFor(GROWER), wheat.id);
        expect(await suggestedFor(GROWER, NORTH.slug)).toContain('crop:wheat');
    });

    it.each([
        ['a farm the person was never in', GROWER, FOREIGN.slug],
        ['a farm the person has left', FORMER, NORTH.slug],
        ['a farm that does not exist', GROWER, `none-${RUN}`],
    ])('refuses %s, in the same words', async (_what, userId, slug) => {
        await expect(listChannels(ctxFor(userId), { tenantSlug: slug })).rejects.toMatchObject({
            status: 403, code: 'NOT_A_MEMBER_OF_THAT_FARM',
        });
    });
});
