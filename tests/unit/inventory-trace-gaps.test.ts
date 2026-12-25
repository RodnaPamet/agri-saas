/**
 * Which harvested lots the trace must say it knows no inputs for.
 */
import { harvestsWithoutField, type TraceGapInput } from '@/lib/inventory/trace-gaps';

type Node = TraceGapInput['root'];
const node = (id: string, over: Partial<Node> = {}): Node => ({
    id,
    lotCode: id.toUpperCase(),
    item: { category: 'HARVESTED_PRODUCE' },
    fields: [],
    ...over,
});
const field = [{ id: 'f1', name: 'Field' }];
const whole = { completeness: { upstream: { status: 'COMPLETE' } } };
const cut = { completeness: { upstream: { status: 'TRUNCATED' } } };

describe('harvestsWithoutField', () => {
    it('believes the server over the field list: seed kept from a harvest shows the field it was SOWN on', () => {
        const root = node('h', { harvestFieldRecorded: false, fields: field });
        expect(harvestsWithoutField({ root, ancestors: [], edges: [], ...whole })).toEqual(['H']);
    });

    it('names it even when a person named some of its sources, and in a trace that was cut', () => {
        const root = node('h', { harvestFieldRecorded: false });
        const seed = node('s', { item: { category: 'SEED' }, harvestFieldRecorded: null });
        expect(harvestsWithoutField({ root, ancestors: [seed], edges: [{ childLotId: 'h' }], ...cut })).toEqual(['H']);
    });

    it('looks above the traced lot: a blend is fine, one harvest in it is not', () => {
        const root = node('blend', { harvestFieldRecorded: null });
        const ancestors = [node('good', { harvestFieldRecorded: true }), node('bad', { harvestFieldRecorded: false })];
        const edges = [{ childLotId: 'blend' }, { childLotId: 'blend' }];
        expect(harvestsWithoutField({ root, ancestors, edges, ...whole })).toEqual(['BAD']);
    });

    it('without the server’s word: only produce with no field and no source, in a trace read whole', () => {
        const alone = (over: Partial<Node>, rest: Partial<TraceGapInput> = whole) =>
            harvestsWithoutField({ root: node('x', over), ancestors: [], edges: [], ...rest });
        expect(alone({})).toEqual(['X']);
        expect(alone({ fields: field })).toEqual([]);
        expect(alone({ item: { category: 'SEED' } })).toEqual([]);
        expect(alone({}, cut)).toEqual([]);
        expect(alone({}, {})).toEqual([]);
        expect(alone({}, { ...whole, fieldsTruncated: true })).toEqual([]);
        expect(
            harvestsWithoutField({ root: node('x'), ancestors: [node('y')], edges: [{ childLotId: 'x' }], ...whole }),
        ).toEqual(['Y']);
    });

    it('a withdrawn harvest is missing nothing', () => {
        const root = node('h', { harvestFieldRecorded: false, withdrawnAt: '2026-08-05T00:00:00.000Z' });
        expect(harvestsWithoutField({ root, ancestors: [], edges: [], ...whole })).toEqual([]);
    });
});
