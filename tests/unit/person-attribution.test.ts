/**
 * The shared attribution rules (owner ruling 2026-12-22), executed against a
 * fake client so each rule is visible on its own. The database-backed proof —
 * published names withheld, farms recorded once, a slug refused — is
 * `tests/integration/dm-sender-identity.test.ts`.
 */
const findFirst = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { tenantMembership: { findFirst: (...a: unknown[]) => findFirst(...a) } },
}));

import {
    resolveActingFarmId,
    resolveFarmNames,
    resolvePublishedNames,
} from '@/app-layer/usecases/person-attribution';

beforeEach(() => findFirst.mockReset());

describe('resolvePublishedNames', () => {
    it('asks for PUBLISHED profiles only, in one query for the whole set', async () => {
        const findMany = jest.fn().mockResolvedValue([]);
        await resolvePublishedNames({ personProfile: { findMany } } as never, ['a', 'b', 'a']);
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(findMany.mock.calls[0][0].where).toEqual({
            userId: { in: ['a', 'b'] },
            published: true,
        });
    });

    it('trims a name and treats a blank one as none', async () => {
        const findMany = jest.fn().mockResolvedValue([
            { userId: 'a', displayName: '  Иван  ' },
            { userId: 'b', displayName: '   ' },
            { userId: 'c', displayName: null },
        ]);
        const names = await resolvePublishedNames({ personProfile: { findMany } } as never, ['a', 'b', 'c']);
        expect([...names]).toEqual([['a', 'Иван']]);
    });

    it('makes no query for an empty set', async () => {
        const findMany = jest.fn();
        expect((await resolvePublishedNames({ personProfile: { findMany } } as never, [])).size).toBe(0);
        expect(findMany).not.toHaveBeenCalled();
    });
});

describe('resolveFarmNames', () => {
    it('drops null ids and de-duplicates before its one query', async () => {
        const findMany = jest.fn().mockResolvedValue([{ id: 't1', name: 'ЗК Победа' }]);
        const farms = await resolveFarmNames({ tenant: { findMany } } as never, ['t1', null, undefined, 't1']);
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(findMany.mock.calls[0][0].where).toEqual({ id: { in: ['t1'] } });
        expect(farms.get('t1')).toBe('ЗК Победа');
    });
});

describe('resolveActingFarmId', () => {
    it('records nothing, and reads nothing, when no slug is sent', async () => {
        expect(await resolveActingFarmId('u1', undefined)).toBeNull();
        expect(await resolveActingFarmId('u1', '')).toBeNull();
        expect(findFirst).not.toHaveBeenCalled();
    });

    it('requires an ACTIVE membership of a LIVE farm with that slug', async () => {
        findFirst.mockResolvedValue({ tenantId: 't1' });
        expect(await resolveActingFarmId('u1', 'pobeda')).toBe('t1');
        expect(findFirst.mock.calls[0][0].where).toEqual({
            userId: 'u1',
            status: 'ACTIVE',
            tenant: { slug: 'pobeda', deletedAt: null },
        });
    });

    it('refuses a slug the caller cannot speak for, with one code for every cause', async () => {
        findFirst.mockResolvedValue(null);
        await expect(resolveActingFarmId('u1', 'not-mine')).rejects.toMatchObject({
            code: 'NOT_A_MEMBER_OF_THAT_FARM',
        });
    });
});
