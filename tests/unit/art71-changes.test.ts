/**
 * чл. 71 (#4098): what differs between the application that was handed in and
 * the register now. A false «промяна» would send a farmer to the office for
 * nothing, so what is NOT a change is asserted as closely as what is.
 */
import { art70Changes, filedProperty, type Art70Contract, type Art70Property } from '@/lib/arenda/art70';

const contract = (over: Partial<Art70Contract> = {}): Art70Contract => ({
    leaseId: 'l1', lessorName: 'Синт Наемодател', kind: 'ARENDA', number: '12', startsOn: '2024-10-01', endsOn: '2034-09-30',
    registered: true, entryNumber: '55', entryDate: '2024-10-08', ...over,
});
const property = (over: Partial<Art70Property> = {}): Art70Property => ({
    propertyId: 'p1', cadastralId: '99871.1.1', areaDca: 12.5, landUse: 'Нива', contracts: [contract()], gaps: [], ...over,
});
const filed = [filedProperty(property(), 'WISH')];
const kinds = (now: Art70Property[], was = filed) => art70Changes(was, now).map((c) => c.kind);

describe('what is kept of an application', () => {
    it('is what the form carries, with no lessor in it', () => {
        expect(filed[0]).toEqual({
            cadastralId: '99871.1.1', areaDca: 12.5, landUse: 'Нива', choice: 'WISH',
            contracts: [{ leaseId: 'l1', kind: 'ARENDA', number: '12', startsOn: '2024-10-01', endsOn: '2034-09-30' }],
        });
        expect(JSON.stringify(filed)).not.toContain('Синт');
    });
});

describe('what counts as a change', () => {
    it('names each of them, with what was handed in and what is there now', () => {
        expect(art70Changes(filed, [property({ areaDca: 10, landUse: 'Ливада' })])).toEqual([
            { cadastralId: '99871.1.1', kind: 'AREA', was: '12.5', now: '10' },
            { cadastralId: '99871.1.1', kind: 'LAND_USE', was: 'Нива', now: 'Ливада' },
        ]);
        expect(art70Changes(filed, [])).toEqual([{ cadastralId: '99871.1.1', kind: 'REMOVED', was: null, now: null }]);
        expect(art70Changes(filed, [property(), property({ propertyId: 'p2', cadastralId: '99871.1.2' })])).toEqual([
            { cadastralId: '99871.1.2', kind: 'ADDED', was: null, now: null },
        ]);
    });

    it('tells a new contract, one that is gone and one that changed apart', () => {
        expect(art70Changes(filed, [property({ contracts: [contract(), contract({ leaseId: 'l2', number: '40' })] })])).toEqual([
            { cadastralId: '99871.1.1', kind: 'CONTRACT_NEW', was: null, now: '40' },
        ]);
        expect(art70Changes(filed, [property({ contracts: [] })])).toEqual([
            { cadastralId: '99871.1.1', kind: 'CONTRACT_GONE', was: '12', now: null },
        ]);
        expect(kinds([property({ contracts: [contract({ endsOn: '2029-09-30' })] })])).toEqual(['CONTRACT_CHANGED']);
        expect(kinds([property({ contracts: [contract({ kind: 'NAEM' })] })])).toEqual(['CONTRACT_CHANGED']);
        expect(kinds([property({ contracts: [contract({ leaseId: 'l2', number: '40' })] })])).toEqual(['CONTRACT_GONE', 'CONTRACT_NEW']);
    });
});

describe('what does not', () => {
    it('is the same register, another lessor, or the marks the form does not carry', () => {
        expect(kinds([property()])).toEqual([]);
        expect(kinds([property({ propertyId: 'entered-again', contracts: [contract({ lessorName: 'Синт Друг', registered: false, entryNumber: null, entryDate: null })] })])).toEqual([]);
    });

    it('is the same contract entered again', () => {
        expect(kinds([property({ contracts: [contract({ leaseId: 'again' })] })])).toEqual([]);
    });

    it('is a field that was empty then, or is empty now: it was filled in by hand', () => {
        const empty = property({ areaDca: null, landUse: null, contracts: [contract({ number: null, startsOn: null, endsOn: null })] });
        expect(kinds([empty])).toEqual([]);
        expect(kinds([property()], [filedProperty(empty, 'NOT_WISH')])).toEqual([]);
    });

    it('is anything about an имот that was left out of the paper', () => {
        const left = [filedProperty(property(), 'LEAVE_OUT')];
        expect(kinds([], left)).toEqual([]);
        expect(kinds([property({ areaDca: 1 })], left)).toEqual([]);
    });
});
