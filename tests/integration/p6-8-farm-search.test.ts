/**
 * The public directory search (P6.8, #1817).
 *
 * Raw SQL against a real database, which is the only place this can be
 * exercised: `similarity()` and `%` are pg_trgm's, so a mocked client would
 * prove nothing about the query that matters.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import {
    searchPublicFarms,
    FARM_SEARCH_MAX_LIMIT,
} from '@/app-layer/usecases/public-farm-profile';
import { transliterate } from '@/lib/bg-transliterate';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });

const REQUIRE_DB = process.env.INTEGRATION_REQUIRE_DB === '1';
if (REQUIRE_DB && !DB_AVAILABLE) {
    throw new Error(
        'INTEGRATION_REQUIRE_DB=1 but no database is reachable. This suite is the only '
            + 'exercise of the trigram SQL; skipping it silently would report a pass for a '
            + 'query that may not even parse.',
    );
}
const describeFn = DB_AVAILABLE ? describe : describe.skip;

/** A prefix unique to this run, so a filter can isolate this suite's rows. */
const RUN = randomUUID().slice(0, 6);
const handles: string[] = [];

async function seed(displayName: string, extra: { oblast?: string; crops?: string[] } = {}) {
    const handle = `srch-${RUN}-${randomUUID().slice(0, 8)}`;
    handles.push(handle);
    await globalPrisma.publicFarmProfile.create({
        data: {
            handle,
            displayName,
            // Populated exactly as the writer does, so the search is tested
            // against the shape production will hold.
            displayNameLatin: transliterate(displayName),
            oblast: extra.oblast ?? null,
            crops: extra.crops ?? [],
            indexable: false,
        },
    });
    return handle;
}

describeFn('searchPublicFarms', () => {
    beforeAll(async () => {
        await globalPrisma.$connect();
    });
    afterAll(async () => {
        if (handles.length > 0) {
            await globalPrisma.publicFarmProfile.deleteMany({ where: { handle: { in: handles } } });
        }
        await globalPrisma.$disconnect();
    });

    // Generic, so the hit type survives the filter. Typed as
    // `Array<{ handle: string }>` first, which compiled at the call sites that
    // only read `handle` and broke the ones reading `score` — tsc caught it
    // where the passing tests had not.
    const mine = <T extends { handle: string }>(hits: T[]): T[] =>
        hits.filter((h) => h.handle.includes(RUN));

    it('a CYRILLIC query finds a Cyrillic name', async () => {
        const h = await seed('Стопанство Победа');
        const hits = mine(await searchPublicFarms({ q: 'Победа' }));
        expect(hits.map((x) => x.handle)).toContain(h);
        expect(hits[0].score).toBeGreaterThan(0);
    });

    it('a LATIN query finds the same farm — the point of the whole design', async () => {
        // Cross-script trigram similarity is ZERO, so this can only work
        // through the stored Latin column. If `displayNameLatin` were empty or
        // the predicate only checked `displayName`, this returns nothing.
        const h = await seed('Стопанство Победа');
        const hits = mine(await searchPublicFarms({ q: 'Pobeda' }));
        expect(hits.map((x) => x.handle)).toContain(h);
    });

    it('`AgroTech` finds «АгроТех», which equality would not', async () => {
        // The realistic query. «АгроТех» transliterates to `AgroTeh` — `х → h`,
        // because transliteration is not translation — so the user's spelling
        // matches nothing exactly and only similarity bridges it.
        const h = await seed('АгроТех');
        expect(transliterate('АгроТех')).toBe('AgroTeh');

        const hits = mine(await searchPublicFarms({ q: 'AgroTech' }));
        expect(hits.map((x) => x.handle)).toContain(h);
    });

    it('a farm that does not match is ABSENT — the control', async () => {
        // Without this, a predicate that matched everything would satisfy
        // every case above.
        await seed('Съвсем Друго Име');
        const hits = mine(await searchPublicFarms({ q: 'Победа' }));
        const names = hits.map((x) => x.displayName);
        expect(names).not.toContain('Съвсем Друго Име');
    });

    describe('filters', () => {
        it('oblast narrows, and is exact', async () => {
            const inDobrich = await seed('Нива Едно', { oblast: 'Добрич' });
            await seed('Нива Две', { oblast: 'Варна' });

            const hits = mine(await searchPublicFarms({ q: 'Нива', oblast: 'Добрич' }));
            expect(hits.map((x) => x.handle)).toContain(inDobrich);
            expect(hits.every((x) => x.oblast === 'Добрич')).toBe(true);
        });

        it('crop narrows by array containment', async () => {
            const wheat = await seed('Житно Поле', { crops: ['пшеница', 'ечемик'] });
            await seed('Слънчево Поле', { crops: ['слънчоглед'] });

            const hits = mine(await searchPublicFarms({ q: 'Поле', crop: 'пшеница' }));
            expect(hits.map((x) => x.handle)).toContain(wheat);
            expect(hits.every((x) => x.crops.includes('пшеница'))).toBe(true);
        });

        it('crop matches regardless of CASE — #1909', async () => {
            // The defect this fixes, and the reason the case above could not
            // see it: that one seeds and queries the SAME lowercase spelling.
            // `crops` is free text stored as typed, so a visitor picking
            // «пшеница» was not shown the farm that typed «Пшеница» — half the
            // wheat farms missing from a filter that looked like it worked.
            const upper = await seed('Главно Поле', { crops: ['Пшеница', 'Ечемик'] });

            const lower = mine(await searchPublicFarms({ q: 'Поле', crop: 'пшеница' }));
            expect(lower.map((x) => x.handle)).toContain(upper);

            // And the other direction, so the fix is not one-sided: a visitor
            // whose filter carries the capitalised spelling finds the farm
            // that typed it lowercase.
            const lowerFarm = await seed('Долно Поле', { crops: ['овес'] });
            const upperQuery = mine(await searchPublicFarms({ q: 'Поле', crop: 'ОВЕС' }));
            expect(upperQuery.map((x) => x.handle)).toContain(lowerFarm);
        });

        it('oblast matches regardless of CASE — #1909', async () => {
            // The same exact-match problem, and it bites harder than it looks:
            // the web editor's oblast is free text while the phone stores one
            // of the 28 `BULGARIA_REGIONS` names, so the two clients can hold
            // different spellings of the same oblast. Tracked separately as a
            // UI change; this makes the FILTER tolerant either way.
            const h = await seed('Казанлъшко', { oblast: 'Стара Загора' });
            const hits = mine(await searchPublicFarms({ oblast: 'стара загора' }));
            expect(hits.map((x) => x.handle)).toContain(h);
        });

        it('a crop filter still EXCLUDES a different crop — the control', async () => {
            // Case-insensitivity must not become "matches anything". Without
            // this, replacing the comparison with `true` would pass every
            // assertion above.
            await seed('Само Слънчоглед', { crops: ['слънчоглед'] });
            const hits = mine(await searchPublicFarms({ crop: 'пшеница' }));
            expect(hits.every((x) => x.crops.some((c) => c.toLowerCase() === 'пшеница'))).toBe(
                true,
            );
        });

        it('a NAMED VARIANT is still a different crop — not fixed here, by design', async () => {
            // «Пшеница (мека)» is not «пшеница», and case-folding does not and
            // should not merge them. Deciding that two spellings name one crop
            // is a catalogue question — what the product lets a farmer call a
            // crop — and #1909 flags it as the larger, separate option.
            //
            // Asserted so the limit is recorded rather than discovered: a
            // reader of this fix should know what it does not claim.
            const variant = await seed('Мека Пшеница', { crops: ['Пшеница (мека)'] });
            const hits = mine(await searchPublicFarms({ crop: 'пшеница' }));
            expect(hits.map((x) => x.handle)).not.toContain(variant);
        });

        it('a filter with no query still works — browse within an oblast', async () => {
            const h = await seed('Само Област', { oblast: 'Русе' });
            const hits = mine(await searchPublicFarms({ oblast: 'Русе' }));
            expect(hits.map((x) => x.handle)).toContain(h);
            // No query means no ranking signal, so every score is 0 rather
            // than a meaningless small number.
            expect(hits.every((x) => x.score === 0)).toBe(true);
        });
    });

    describe('bounds', () => {
        it('the limit is capped, not trusted', async () => {
            for (let i = 0; i < 3; i++) await seed(`Групово ${i}`);
            const hits = await searchPublicFarms({ q: 'Групово', limit: 9999 });
            expect(hits.length).toBeLessThanOrEqual(FARM_SEARCH_MAX_LIMIT);
        });

        it('a limit of 1 returns one', async () => {
            await seed('Единично Едно');
            await seed('Единично Две');
            const hits = await searchPublicFarms({ q: 'Единично', limit: 1 });
            expect(hits).toHaveLength(1);
        });

        it('a zero or negative limit is floored to 1, not treated as unlimited', async () => {
            await seed('Нулево Име');
            // `LIMIT 0` returns nothing and would read as "no matches"; a
            // negative one is a SQL error. Both are caller mistakes that must
            // not become a different answer.
            expect(await searchPublicFarms({ q: 'Нулево', limit: 0 })).toHaveLength(1);
            expect(await searchPublicFarms({ q: 'Нулево', limit: -5 })).toHaveLength(1);
        });
    });

    it('ranks the better match first', async () => {
        const exact = await seed('Победа');
        await seed('Победа Голяма Стопанска Единица');

        const hits = mine(await searchPublicFarms({ q: 'Победа' }));
        // The shorter name shares a greater proportion of its trigrams, so it
        // scores higher. Asserted as an ordering rather than a value, because
        // the exact numbers are pg_trgm's business.
        expect(hits[0].handle).toBe(exact);
        expect(hits[0].score).toBeGreaterThanOrEqual(hits[hits.length - 1].score);
    });

    // #3861: a farm that published its full registered name. `similarity`
    // compares the query with the WHOLE name, so «Победа» scored 0.24 here,
    // under pg_trgm's 0.3, and the farm looked as if it was not on Agrent.
    describe('a long registered name, by the name everybody uses — #3861', () => {
        const LONG = 'Земеделска кооперация Победа';

        it.each(['Победа', 'победа', 'ПОБЕДА', 'Pobeda', 'pobeda', 'обеда', 'Кооперация Победа'])(
            'is found by «%s», and an unrelated farm is not',
            async (q) => {
                const long = await seed(LONG);
                const other = await seed('Съвсем Друго Име');
                const found = mine(await searchPublicFarms({ q, limit: 50 })).map((x) => x.handle);
                expect(found).toContain(long);
                expect(found).not.toContain(other);
            },
        );

        it('shares «Земеделска кооперация» with other farms, and does not bring them', async () => {
            const cooperative = await seed('Земеделска кооперация Изгрев');
            const found = mine(await searchPublicFarms({ q: 'Победа', limit: 50 }));
            expect(found.map((x) => x.handle)).not.toContain(cooperative);
        });

        it('the shorter name comes first, then the long one', async () => {
            const long = await seed(LONG);
            const short = await seed('Победа');
            const order = mine(await searchPublicFarms({ q: 'Победа', limit: 50 })).map((x) => x.handle);
            expect(order.indexOf(short)).toBeGreaterThanOrEqual(0);
            expect(order.indexOf(long)).toBeGreaterThan(order.indexOf(short));
        });

        it('oblast and crop still narrow it', async () => {
            const here = await seed(LONG, { oblast: 'Плевен', crops: ['Пшеница'] });
            const elsewhere = await seed(LONG, { oblast: 'Варна', crops: ['Пшеница'] });
            const otherCrop = await seed(LONG, { oblast: 'Плевен', crops: ['Овес'] });
            const found = mine(
                await searchPublicFarms({ q: 'победа', oblast: 'Плевен', crop: 'пшеница', limit: 50 }),
            ).map((x) => x.handle);
            expect(found).toContain(here);
            expect(found).not.toContain(elsewhere);
            expect(found).not.toContain(otherCrop);
        });

        it('LIKE wildcards in the query are ordinary characters', async () => {
            await seed(LONG);
            const percent = await seed('Агро 100% Био');
            for (const q of ['%', '_', '%%', '_____', '\\']) {
                const names = mine(await searchPublicFarms({ q, limit: 50 })).map((x) => x.displayName);
                expect(names).not.toContain(LONG);
            }
            const found = mine(await searchPublicFarms({ q: '100%', limit: 50 })).map((x) => x.handle);
            expect(found).toContain(percent);
        });
    });

    it('returns projection fields only — no PII, no tenantId', async () => {
        await seed('Проверка Полета');
        const hits = mine(await searchPublicFarms({ q: 'Проверка' }));
        expect(hits.length).toBeGreaterThan(0);
        expect(Object.keys(hits[0]).sort()).toEqual(
            ['crops', 'displayName', 'handle', 'oblast', 'score', 'tagline'].sort(),
        );
    });
});
