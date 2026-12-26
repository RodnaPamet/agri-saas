import { FARM_DELETE_MODELS, orderForDeletion } from '@/lib/privacy/farm-erasure-registry';

const edge = (child: string, parent: string, soft = false) => ({ child, parent, soft });

describe('orderForDeletion', () => {
    it('puts children before parents', () => {
        expect(orderForDeletion(['A', 'B', 'C'], [edge('B', 'A'), edge('C', 'B')])).toEqual(['C', 'B', 'A']);
    });

    it('honours a SET NULL edge, because it rewrites the child', () => {
        expect(orderForDeletion(['A', 'B'], [edge('B', 'A', true)])).toEqual(['B', 'A']);
    });

    it('breaks a cycle at its SET NULL edge', () => {
        // An article points at its current version, a version at its article.
        const edges = [edge('Version', 'Article'), edge('Article', 'Version', true)];
        expect(orderForDeletion(['Article', 'Version'], edges)).toEqual(['Version', 'Article']);
    });

    it('refuses a cycle with no order instead of guessing', () => {
        expect(() => orderForDeletion(['A', 'B'], [edge('A', 'B'), edge('B', 'A')])).toThrow(/no deletion order/);
    });

    it('ignores a row that points at its own table, and tables it was not given', () => {
        expect(orderForDeletion(['A'], [edge('A', 'A'), edge('Elsewhere', 'A')])).toEqual(['A']);
    });

    it('returns every table once', () => {
        expect(orderForDeletion(FARM_DELETE_MODELS, []).sort()).toEqual([...FARM_DELETE_MODELS].sort());
    });
});
