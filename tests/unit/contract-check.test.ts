import { contractNotes, type ContractDates } from '@/lib/arenda/contract-check';

const TODAY = '2024-12-30';
const notes = (over: Partial<ContractDates>) =>
    contractNotes({ kind: 'ARENDA', startsOn: '2024-10-01', endsOn: '2034-09-30', entered: true, ...over }, TODAY);

it('says nothing about an ordinary contract', () => {
    expect(notes({})).toEqual([]);
    expect(notes({ kind: 'NAEM', endsOn: '2025-09-30', entered: false })).toEqual([]);
});

it('says nothing about one that is already over', () => {
    const dates = { startsOn: '2022-10-01', entered: false };
    expect(notes({ ...dates, endsOn: '2024-03-01' })).toEqual([]);
    expect(notes({ ...dates, endsOn: '2025-03-01' })).toEqual(['SHORT_ARENDA', 'ENDS_BEFORE_31_MAY', 'NEEDS_ENTRY']);
});

describe('аренда under five farming years', () => {
    it.each([
        ['2024-10-01', '2028-09-30', true],
        ['2024-10-01', '2028-10-01', true],
        ['2024-10-01', '2029-09-30', false],
        ['2024-10-01', '2029-10-01', false],
        // Signed after the year began: five farming years all the same.
        ['2024-11-15', '2029-09-30', false],
        ['2024-11-15', '2028-09-30', true],
    ])('%s to %s: %s', (startsOn, endsOn, short) => {
        expect(notes({ startsOn, endsOn })).toEqual(short ? ['SHORT_ARENDA'] : []);
    });

    it('is not said of наем, of a term not known, or of dates the wrong way round', () => {
        expect(notes({ kind: 'NAEM', endsOn: '2027-09-30' })).toEqual([]);
        expect(notes({ startsOn: null, endsOn: '2027-09-30' })).toEqual([]);
        expect(notes({ startsOn: '2027-10-01', endsOn: '2027-09-30' })).toEqual([]);
    });
});

describe('the last day against 31 May', () => {
    it.each([
        ['2034-05-30', true],
        ['2034-05-31', false],
        ['2034-01-10', true],
    ])('%s: %s', (endsOn, early) => {
        expect(notes({ startsOn: '2010-10-01', endsOn })).toEqual(early ? ['ENDS_BEFORE_31_MAY'] : []);
    });
});

describe('the entry in the property register', () => {
    it('is asked of аренда, and of наем for more than a year', () => {
        expect(notes({ entered: false })).toEqual(['NEEDS_ENTRY']);
        const naem = (endsOn: string) => notes({ kind: 'NAEM', endsOn, entered: false });
        expect(naem('2025-10-01')).toEqual([]);
        expect(naem('2025-10-02')).toEqual(['NEEDS_ENTRY']);
        // An empty form says nothing yet.
        expect(notes({ startsOn: null, endsOn: null, entered: false })).toEqual([]);
    });
});
