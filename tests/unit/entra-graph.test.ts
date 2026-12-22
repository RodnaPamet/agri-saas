/**
 * EI-1 — Graph helper: cursor pagination, de-dup, and saying when it could not look.
 */
import { fetchUserGroupsFromGraph, lookupGroupFromGraph } from '@/lib/auth/entra-graph';

function jsonRes(body: unknown, ok = true): Response {
    return { ok, json: async () => body } as unknown as Response;
}

describe('fetchUserGroupsFromGraph', () => {
    it('concatenates all pages following @odata.nextLink', async () => {
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(
                jsonRes({ value: [{ id: 'g1' }, { id: 'g2' }], '@odata.nextLink': 'https://graph/p2' }),
            )
            .mockResolvedValueOnce(jsonRes({ value: [{ id: 'g3' }] }));

        const { groups, complete } = await fetchUserGroupsFromGraph('tok', fetchImpl as unknown as typeof fetch);
        expect(complete).toBe(true);
        expect(groups.map((g) => g.id)).toEqual(['g1', 'g2', 'g3']);
        expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('de-duplicates ids that appear across pages', async () => {
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(jsonRes({ value: [{ id: 'g1' }], '@odata.nextLink': 'x' }))
            .mockResolvedValueOnce(jsonRes({ value: [{ id: 'g1' }, { id: 'g2' }] }));
        const { groups } = await fetchUserGroupsFromGraph('tok', fetchImpl as unknown as typeof fetch);
        expect(groups.map((g) => g.id)).toEqual(['g1', 'g2']);
    });

    it('sends the bearer token', async () => {
        const fetchImpl = jest.fn().mockResolvedValue(jsonRes({ value: [] }));
        await fetchUserGroupsFromGraph('my-token', fetchImpl as unknown as typeof fetch);
        expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe('Bearer my-token');
    });

    it.each([
        ['a non-OK response', () => Promise.resolve(jsonRes({}, false))],
        ['a transport error', () => Promise.reject(new Error('network'))],
        ['a body that is not a page', () => Promise.resolve(jsonRes({}))],
    ])('reports %s as incomplete, keeping the pages already read', async (_n, second) => {
        const fetchImpl = jest
            .fn()
            .mockResolvedValueOnce(jsonRes({ value: [{ id: 'g1' }], '@odata.nextLink': 'p2' }))
            .mockImplementationOnce(second);
        expect(await fetchUserGroupsFromGraph('t', fetchImpl as unknown as typeof fetch)).toEqual({
            groups: [{ id: 'g1' }],
            complete: false,
        });
    });

    it('a person in no groups is a complete answer', async () => {
        const fetchImpl = jest.fn().mockResolvedValue(jsonRes({ value: [] }));
        expect(await fetchUserGroupsFromGraph('t', fetchImpl as unknown as typeof fetch)).toEqual({
            groups: [],
            complete: true,
        });
    });

    it('caps pagination at maxPages (runaway guard)', async () => {
        const fetchImpl = jest.fn().mockResolvedValue(
            jsonRes({ value: [{ id: 'g' }], '@odata.nextLink': 'loop' }),
        );
        const { complete } = await fetchUserGroupsFromGraph('t', fetchImpl as unknown as typeof fetch, 3);
        expect(fetchImpl).toHaveBeenCalledTimes(3);
        expect(complete).toBe(false);
    });
});

describe('lookupGroupFromGraph', () => {
    it('returns id + displayName', async () => {
        const fetchImpl = jest.fn().mockResolvedValue(jsonRes({ id: 'g1', displayName: 'Leads' }));
        expect(await lookupGroupFromGraph('t', 'g1', fetchImpl as unknown as typeof fetch)).toEqual({
            id: 'g1',
            displayName: 'Leads',
        });
    });
    it('returns null on failure', async () => {
        const fetchImpl = jest.fn().mockResolvedValue(jsonRes({}, false));
        expect(await lookupGroupFromGraph('t', 'g1', fetchImpl as unknown as typeof fetch)).toBeNull();
    });
});
