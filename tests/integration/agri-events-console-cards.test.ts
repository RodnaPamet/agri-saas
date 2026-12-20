/**
 * #3078 — one event entered through the console wakes the EVENT card kind.
 *
 * P9.4 shipped the EVENT generator DORMANT on purpose: `AgriEvent` had no
 * producer, so `created: 0` would otherwise have been ambiguous between "no
 * event is coming up" and "the generator is broken". The owner console is the
 * producer, and this suite is the end-to-end claim that it is ENOUGH: an event
 * written by the same usecase the console's route calls flips the reading to
 * `dormant: false` and puts a card in a crop channel.
 *
 * The data is obviously synthetic on purpose — owner ruling 2026-12-20: never
 * write real or example event data anywhere it could render as the platform's
 * own. Everything this suite creates is deleted in `afterAll`, because an
 * upcoming event left behind would wake the kind for every OTHER suite.
 *
 * The control matters as much as the case: the same run with the event
 * removed must report dormant again (when nothing else is upcoming), or "not
 * dormant" is also what a generator that ignores its source would say.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = randomUUID().slice(0, 8);
const CROP_CHANNEL = `c-evt-${TAG}`;
const TITLE = `TEST-ONLY synthetic event ${TAG}`;
let eventId = '';

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await prisma.$connect();
    await prisma.channel.create({
        data: {
            id: CROP_CHANNEL,
            key: `crop:test-evt-${TAG}`,
            kind: 'CROP',
            nameBg: 'Тест култура',
            nameEn: 'Test crop',
        },
    });
});

afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await prisma.channelPost.deleteMany({ where: { channelId: CROP_CHANNEL } });
    await prisma.channel.deleteMany({ where: { id: CROP_CHANNEL } });
    await prisma.agriEvent.deleteMany({ where: { title: TITLE } });
    await prisma.$disconnect();
});

describeFn('#3078 — the console is the EVENT kind’s producer', () => {
    it('one upcoming event makes the kind NOT dormant and writes a card', async () => {
        const { createAgriEvent } = await import('@/app-layer/usecases/agri-events');
        const { runChannelCards } = await import('@/app-layer/jobs/channel-cards');

        // A minute ahead: soonest of anything a sibling suite could have left
        // upcoming, so the generator's `take: 1` picks THIS one.
        const startsAt = new Date(Date.now() + 60_000);
        const created = await createAgriEvent(
            { title: TITLE, category: 'fair', startsAt, place: 'TEST-ONLY place' },
            { actor: { kind: 'user', userId: `u-${TAG}` }, requestId: `req-${TAG}` },
        );
        eventId = created.id;

        const r = await runChannelCards();
        expect(r.byKind.EVENT.dormant).toBe(false);
        expect(r.byKind.EVENT.eligible).toBeGreaterThan(0);

        const cards = await prisma.channelPost.findMany({
            where: { channelId: CROP_CHANNEL, cardKind: 'EVENT' },
            select: { body: true, cardPayloadJson: true },
        });
        expect(cards).toHaveLength(1);
        expect(cards[0].body).toContain(TITLE);
        expect(cards[0].cardPayloadJson).toMatchObject({ eventId });
    });

    it('the control: with that event gone, an otherwise empty catalogue reads dormant again', async () => {
        const { deleteAgriEvent } = await import('@/app-layer/usecases/agri-events');
        const { runChannelCards } = await import('@/app-layer/jobs/channel-cards');

        await deleteAgriEvent(eventId, {
            actor: { kind: 'user', userId: `u-${TAG}` },
            requestId: `req-${TAG}`,
        });
        const upcoming = await prisma.agriEvent.count({ where: { startsAt: { gte: new Date() } } });
        const r = await runChannelCards();
        if (upcoming === 0) {
            expect(r.byKind.EVENT.dormant).toBe(true);
        } else {
            // A sibling suite's event is live in this shared database — the
            // reading must then still be awake, never silently dormant.
            expect(r.byKind.EVENT.dormant).toBe(false);
        }
    });
});
